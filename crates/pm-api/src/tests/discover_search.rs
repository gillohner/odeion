//! Search, item pages, Home and Discover, profiles, comments and smart playlists.
//!
//! Part of pm-api's unit tests (`mod tests` in lib.rs, which holds the helpers these use). A new
//! test of this area goes at the end of this file.

use super::*;

#[tokio::test]
async fn new_releases_come_from_musicbrainz_for_tagged_artists() {
    let artist_mbid = "056e4f3e-d505-4dad-8ec1-d04f521cbb56";
    let fresh_rg = "11111111-2222-3333-4444-555555555555";
    let owned_rg = "66666666-7777-8888-9999-000000000000";
    let today = time::OffsetDateTime::now_utc().date();
    let recent = (today - time::Duration::days(30)).to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let hits2 = hits.clone();
    let mock = Router::new().route(
        "/ws/2/release-group",
        get(move |Query(q): Query<std::collections::HashMap<String, String>>| {
            let hits = hits2.clone();
            let recent = recent.clone();
            async move {
                hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                assert_eq!(q.get("artist").map(String::as_str), Some(artist_mbid));
                Json(serde_json::json!({"release-group-count": 4, "release-group-offset": 0, "release-groups": [
                    {"id": fresh_rg, "title": "Brand New", "first-release-date": recent, "primary-type": "Album", "secondary-types": []},
                    {"id": owned_rg, "title": "Already Here", "first-release-date": recent, "primary-type": "EP", "secondary-types": []},
                    {"id": "aaaaaaaa-0000-0000-0000-000000000000", "title": "Old", "first-release-date": "2001-05-01", "primary-type": "Album", "secondary-types": []},
                    {"id": "bbbbbbbb-0000-0000-0000-000000000000", "title": "Live", "first-release-date": recent, "primary-type": "Album", "secondary-types": ["Live"]}
                ]}))
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    s.info_bases.write().unwrap().musicbrainz = format!("http://127.0.0.1:{port}");
    s.set_contact("tests@example.org").ok();
    {
        let lib = s.library.lock().unwrap();
        let mut t = pm_model::Track {
            id: None,
            title: "Song".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Daft Punk".into(),
                mbid: Some(pm_model::Mbid::parse(artist_mbid).unwrap()),
            }],
            album: Some(pm_model::Album {
                id: None,
                title: "Already Here".into(),
                album_artist: Some("Daft Punk".into()),
                release_mbid: None,
                release_group_mbid: Some(pm_model::Mbid::parse(owned_rg).unwrap()),
                year: Some(2026),
                upc: None,
                total_discs: None,
            }),
            track_no: Some(1),
            disc_no: None,
            duration_ms: Some(1000),
            file: pm_model::AudioFile {
                path: dir.path().join("song.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(1000),
            },
            recording_mbid: None,
            isrc: None,
            acoustid: None,
            canonical: None,
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        t.id = None;
        lib.upsert_track(&t).unwrap();
    }
    let app = router(s.clone());
    // First call: nothing cached yet, a refresh starts in the background.
    let (st, p) = call(&app, "GET", "/v1/library/new-releases", None).await;
    assert_eq!(st, StatusCode::OK, "{p}");
    assert_eq!(p["artists_total"], 1);
    let mut page = p;
    for _ in 0..300 {
        if page["artists_checked"] == 1 && page["refreshing"] == false {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        page = call(&app, "GET", "/v1/library/new-releases", None).await.1;
    }
    assert_eq!(page["artists_checked"], 1, "{page}");
    let items = page["items"].as_array().unwrap();
    let titles: Vec<&str> = items.iter().map(|i| i["title"].as_str().unwrap()).collect();
    assert_eq!(
        titles,
        ["Brand New", "Already Here"],
        "old and live records are left out"
    );
    assert!(items[0].get("in_library").is_none());
    assert_eq!(items[1]["in_library"]["title"], "Already Here");
    assert_eq!(
        items[0]["url"],
        format!("https://musicbrainz.org/release-group/{fresh_rg}")
    );
    // Cached for a week: another page read does not hit MusicBrainz again.
    let before = hits.load(std::sync::atomic::Ordering::SeqCst);
    call(&app, "GET", "/v1/library/new-releases", None).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), before);
}

/// `GET /v1/discover/play` resolves through the node's connected
/// services: with nothing connected it names the services that have the
/// song (and offers a preview); once the library owns the recording it
/// plays from there.
#[tokio::test]
async fn play_plan_resolves_through_connected_services() {
    let fixture = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-pubky/tests/fixtures/pinakes/music/detail-tidal-track-bohemian.json"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new().route(
        "/v1/resources/by-uri",
        get(move || {
            let fixture = fixture.clone();
            async move { ([(header::CONTENT_TYPE, "application/json")], fixture) }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let q = "/v1/discover/play?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F534050211";
    let (st, plan) = call(&app, "GET", q, None).await;
    assert_eq!(st, StatusCode::OK, "{plan}");
    assert!(plan["plays_from"].is_null(), "nothing is connected: {plan}");
    let connect: Vec<&str> = plan["connect"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        connect.contains(&"tidal") && connect.contains(&"spotify"),
        "{plan}"
    );
    assert_eq!(plan["preview"]["service"], "deezer");
    assert_eq!(plan["preview"]["mode"], "preview");
    assert!(plan["items"].is_null() || plan["items"].as_array().unwrap().is_empty());
    // The item page says the same, without expanding anything.
    let (st, d) = call(
        &app,
        "GET",
        "/v1/discover/item?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F534050211",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{d}");
    assert!(d["item"]["plays_from"].is_null());
    assert_eq!(d["item"]["connect"][0], "tidal");
    assert_eq!(d["item"]["page"], "https://tidal.com/track/534050211");
    // Own the recording: the library wins. The MBID is the one in the flat read's top-level
    // `facts` (api_shape 2), so this fails if the node can't read them.
    let tid = {
        let lib = s.library.lock().unwrap();
        let mbid = pm_model::Mbid::parse("759d23d2-f48b-4197-a364-d9e00aa27bed").unwrap();
        let t = pm_model::Track {
            id: None,
            title: "Bohemian Rhapsody".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Queen".into(),
                mbid: None,
            }],
            album: None,
            track_no: Some(11),
            disc_no: None,
            duration_ms: Some(355_000),
            file: pm_model::AudioFile {
                path: dir.path().join("bo.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(355_000),
            },
            recording_mbid: Some(mbid),
            isrc: None,
            acoustid: None,
            canonical: Some((
                pm_model::MusicUri::Recording { mbid },
                pm_model::Confidence::TaggedMbid,
            )),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        lib.upsert_track(&t).unwrap().0
    };
    let (st, plan) = call(&app, "GET", q, None).await;
    assert_eq!(st, StatusCode::OK, "{plan}");
    assert_eq!(plan["plays_from"]["service"], "library");
    assert_eq!(plan["plays_from"]["mode"], "full");
    assert_eq!(plan["track_ids"][0], tid);
    assert!(plan["connect"].is_null());
}

/// Favourites and playlist items from other services render as rows:
/// Pinakes's card gives title, artist and cover in one batch; a link
/// nobody knows keeps an empty title (never the URL) and its service.
#[tokio::test]
async fn describe_names_links_outside_the_library() {
    let card = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-pubky/tests/fixtures/pinakes/music/card-tidal-track-bohemian.json"
    ))
    .unwrap();
    let card: serde_json::Value = serde_json::from_str(&card).unwrap();
    let card = serde_json::json!([card.get("card").cloned().unwrap_or(card.clone())]).to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let asked2 = asked.clone();
    let mock = Router::new().route(
        "/v1/resources/lookup",
        post(move |body: String| {
            asked2.lock().unwrap().push(body);
            let card = card.clone();
            async move { ([(header::CONTENT_TYPE, "application/json")], card) }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let body = serde_json::json!({"uris": ["https://tidal.com/track/534050211", "https://tidal.com/album/338204560"]});
    let (st, v) = call(&app, "POST", "/v1/discover/describe", Some(body.clone())).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let v = v.as_array().unwrap();
    assert_eq!(v.len(), 2);
    assert_eq!(v[0]["title"], "Bohemian Rhapsody");
    assert!(v[0]["image"].as_str().unwrap().starts_with("https://"));
    assert!(v[1]["title"].is_null(), "never the URL as a name: {}", v[1]);
    assert_eq!(v[1]["site"], "TIDAL");
    assert_eq!(v[1]["page"], "https://tidal.com/album/338204560");
    // Cached: the same answer without asking Pinakes for the link it knew.
    asked.lock().unwrap().clear();
    let (st, again) = call(&app, "POST", "/v1/discover/describe", Some(body)).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(again[0]["title"], "Bohemian Rhapsody");
    let asked = asked.lock().unwrap();
    assert!(
        !asked.iter().any(|b| b.contains("track/534050211")),
        "asked again: {asked:?}"
    );
}

/// An item page for a link nobody tagged (owner bug "Pinakes has not seen
/// this link"): by-uri says 404, so the node asks Pinakes to read it
/// (once, even for two pages at the same time); while Pinakes reads, the
/// page answers with what is known and `reading`; then the card arrives.
#[tokio::test]
async fn an_unknown_link_is_resolved_never_an_error() {
    let card = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-pubky/tests/fixtures/pinakes/music/card-deezer-album-cut-to-the-feeling.json"
    ))
    .unwrap();
    let resolves = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let r2 = resolves.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new()
        .route(
            "/v1/resources/by-uri",
            get(|| async { (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#) }),
        )
        .route(
            "/v1/resolve",
            post(move |Json(body): Json<serde_json::Value>| {
                let card = card.clone();
                let n = r2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    assert_eq!(body["uri"], "https://www.deezer.com/album/41839661");
                    // Slow enough that two pages overlap.
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    if n == 0 {
                        let mut v: serde_json::Value = serde_json::from_str(&card).unwrap();
                        v["status"] = "pending".into();
                        v["also_on"] = serde_json::json!([]);
                        (
                            StatusCode::ACCEPTED,
                            [(header::CONTENT_TYPE, "application/json")],
                            v.to_string(),
                        )
                    } else {
                        (StatusCode::OK, [(header::CONTENT_TYPE, "application/json")], card)
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let q = "/v1/discover/item?uri=https%3A%2F%2Fwww.deezer.com%2Falbum%2F41839661";
    let (a, b) = tokio::join!(call(&app, "GET", q, None), call(&app, "GET", q, None));
    for (st, d) in [&a, &b] {
        assert_eq!(*st, StatusCode::OK, "never an error page: {d}");
        assert_eq!(d["reading"], true, "{d}");
        assert_eq!(
            d["item"]["title"], "Cut To The Feeling",
            "the pending card's name: {d}"
        );
    }
    assert_eq!(
        resolves.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "one resolve for two pages"
    );
    // A moment later the page asks again and Pinakes has read it.
    *s.pinakes_reader.retry_after.lock().unwrap() = std::time::Duration::ZERO;
    let (st, d) = call(&app, "GET", q, None).await;
    assert_eq!(st, StatusCode::OK, "{d}");
    assert!(d["reading"].is_null(), "{d}");
    assert_eq!(d["upc"], "0602557656527");
    assert!(!d["item"]["also_on"].as_array().unwrap().is_empty());
    assert_eq!(resolves.load(std::sync::atomic::Ordering::SeqCst), 2);
    // Found cards are cached: no more resolves.
    *s.pinakes_reader.retry_after.lock().unwrap() = crate::pinakes_reader::RETRY_AFTER;
    call(&app, "GET", q, None).await;
    assert_eq!(resolves.load(std::sync::atomic::Ordering::SeqCst), 2);
}

/// A page that goes away while its link waits to be read (its request is dropped) does not
/// hold up the reader: that read is finished all the same, and the next link is read after
/// it. (Before, the read stood still with its turn taken, and no other link was read until
/// someone asked for the same one again.)
#[tokio::test]
async fn a_page_that_goes_away_does_not_hold_up_the_link_reader() {
    use std::sync::atomic::Ordering::SeqCst;
    use std::time::Duration;
    // (Pinakes answers every read with a card it is still reading)
    let mut pending: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-pubky/tests/fixtures/pinakes/music/card-deezer-album-cut-to-the-feeling.json"
        ))
        .unwrap(),
    )
    .unwrap();
    pending["status"] = "pending".into();
    pending["also_on"] = serde_json::json!([]);
    let pending = pending.to_string();
    let resolves = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let r2 = resolves.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new()
        .route(
            "/v1/resources/by-uri",
            get(|| async { (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#) }),
        )
        .route(
            "/v1/resolve",
            post(move || {
                r2.fetch_add(1, SeqCst);
                let pending = pending.clone();
                async move {
                    (
                        StatusCode::ACCEPTED,
                        [(header::CONTENT_TYPE, "application/json")],
                        pending,
                    )
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let link = |n: u32| format!("https://www.deezer.com/album/{n}");
    let (two, three) = (link(2), link(3));
    // A first link is read: from now on the next read waits its turn
    crate::pinakes_reader::card(&s, &link(1)).await;
    assert_eq!(resolves.load(SeqCst), 1);
    // Whoever asked for a second link goes away while that read waits
    let gone = tokio::time::timeout(
        Duration::from_millis(100),
        crate::pinakes_reader::resolve(&s, &two),
    );
    assert!(gone.await.is_err(), "the second read waits its turn");
    assert_eq!(resolves.load(SeqCst), 1);
    // A third link is read after it
    let third = tokio::time::timeout(
        crate::pinakes_reader::RESOLVE_INTERVAL * 4,
        crate::pinakes_reader::card(&s, &three),
    );
    assert!(
        third.await.is_ok(),
        "the reader is held up by a page that went away"
    );
    assert_eq!(resolves.load(SeqCst), 3, "the second link was read too");
    // and its answer is kept: asking again reads nothing
    crate::pinakes_reader::card(&s, &two).await;
    assert_eq!(resolves.load(SeqCst), 3);
}

/// One item page (docs/ux/08-item-page.md): an album only a service knows
/// lists its songs (each with its own song page), Pinakes not knowing the
/// link is no error, and library albums and songs answer the same shape.
#[tokio::test]
async fn item_pages_list_songs_for_every_source() {
    let t = |id: u64, title: &str, n: u64| {
        serde_json::json!({"id": id, "title": title, "duration": 200 + n, "track_position": n, "preview": "http://x/p.mp3",
            "artist": {"id": 7, "name": "DAT ADAM"}, "album": {"id": 1999, "title": "HYDRA 3D"}})
    };
    let album = serde_json::json!({"id": 1999, "title": "HYDRA 3D", "release_date": "2024-01-01", "cover_big": "http://img/h.jpg",
        "artist": {"id": 7, "name": "DAT ADAM"}, "tracks": {"data": [t(11, "HYDRA", 1), t(12, "MEDUSA", 2), t(13, "NEBEL", 3)]}});
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new()
        .route(
            "/album/{id}",
            get(move || {
                let a = album.clone();
                async move { Json(a) }
            }),
        )
        // Pinakes has never seen the link and cannot read it.
        .route(
            "/v1/resources/by-uri",
            get(|| async { (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#) }),
        )
        .route(
            "/v1/resolve",
            post(|| async { (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    *s.deezer_base.write().unwrap() = format!("http://127.0.0.1:{port}");
    let app = router(s.clone());
    let id = discover::page_id("https://www.deezer.com/album/1999");
    assert_eq!(
        discover::url_of_page("album", &id).as_deref(),
        Some("https://www.deezer.com/album/1999"),
        "page ids round-trip"
    );
    let (st, pg) = call(&app, "GET", &format!("/v1/item/album/{id}"), None).await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert_eq!(pg["title"], "HYDRA 3D");
    assert_eq!(pg["artist"]["name"], "DAT ADAM");
    let songs = pg["songs"].as_array().unwrap();
    assert_eq!(songs.len(), 3, "{pg}");
    assert_eq!(songs[1]["title"], "MEDUSA");
    assert_eq!(songs[1]["no"], 2);
    assert_eq!(songs[1]["uri"], "deezer:track:12", "each row plays its own track");
    let song_id = songs[1]["id"].as_str().unwrap();
    assert_eq!(
        discover::url_of_page("song", song_id).as_deref(),
        Some("https://www.deezer.com/track/12"),
        "the title opens that song's page"
    );
    assert_eq!(pg["plays_from"]["mode"], "preview");
    assert_eq!(pg["target"]["uri"], "https://www.deezer.com/album/1999");
    assert_eq!(pg["section"], "home");
    // The library: an album and a song answer the same shape.
    let (aid, tid) = {
        let lib = s.library.lock().unwrap();
        let mut tr = untagged_track(dir.path().join("01.flac"), "Death on Two Legs", "Queen");
        tr.album = Some(pm_model::Album {
            id: None,
            title: "A Night at the Opera".into(),
            album_artist: Some("Queen".into()),
            release_mbid: None,
            release_group_mbid: None,
            year: Some(1975),
            upc: None,
            total_discs: None,
        });
        let mbid = pm_model::Mbid::parse("b1a9c0e9-d987-4042-ae91-78d6a3267d69").unwrap();
        tr.canonical = Some((
            pm_model::MusicUri::Recording { mbid },
            pm_model::Confidence::TaggedMbid,
        ));
        let tid = lib.upsert_track(&tr).unwrap();
        let t = lib.get_track(tid).unwrap().unwrap();
        (t.album.unwrap().id.unwrap(), tid)
    };
    // Another recording of the same song (a live take) in the library
    let live = {
        let lib = s.library.lock().unwrap();
        let tr = untagged_track(dir.path().join("02.flac"), "Death on Two Legs (Live)", "Queen");
        lib.upsert_track(&tr).unwrap()
    };
    assert_eq!(id, "deezer-1999", "a service page has a readable id");
    let (st, al) = call(&app, "GET", &format!("/v1/item/album/lib-{aid}"), None).await;
    assert_eq!(st, StatusCode::OK, "{al}");
    assert_eq!(al["songs"][0]["track_id"], tid.0);
    assert_eq!(
        al["songs"][0]["id"], "mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69",
        "matched songs use their canonical id"
    );
    assert_eq!(al["target"]["album_id"], aid);
    assert_eq!(al["section"], "albums");
    // The canonical id opens the library's song page.
    let (st, so) = call(
        &app,
        "GET",
        "/v1/item/song/mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{so}");
    assert_eq!(so["target"]["track_id"], tid.0);
    // The generic id is the song's global page; the library copy is one of its sources
    assert_eq!(so["id"], "mb-b1a9c0e9-d987-4042-ae91-78d6a3267d69");
    assert_eq!(so["source_id"], "global");
    assert!(
        so["also_on"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["page"] == format!("lib-{}", tid.0)),
        "{so}"
    );
    // The library page itself is the thin view, linking to the global page
    let (_, lp) = call(&app, "GET", &format!("/v1/item/song/lib-{}", tid.0), None).await;
    assert_eq!(
        lp["song_uri"],
        "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69"
    );
    // Versions are other recordings only; the page itself and MusicBrainz are not "also on"
    let versions = so["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 1, "{so}");
    assert_eq!(versions[0]["page"], format!("lib-{}", live.0));
    assert!(so["also_on"]
        .as_array()
        .unwrap()
        .iter()
        .all(|v| v["source"] != "musicbrainz" && v["page"] != so["id"]));
    assert_eq!(so["album"]["id"], format!("lib-{aid}"));
    assert!(
        so["about"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["label"] == "File"),
        "library facts in About"
    );
    let (st, _) = call(&app, "GET", "/v1/item/playlist/x", None).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

/// Search finds Pubky tags (STEWARD-FIX-search-tags.md): a term that only a tag matches
/// still finds the song; `#a #b` asks for both tags; suggestions list yours first.
#[tokio::test]
async fn search_finds_songs_by_their_pubky_tags() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let card = |id: &str, name: &str| serde_json::json!({"id": id, "uri": format!("https://www.deezer.com/track/{id}"), "status": "ok", "type": "MusicRecording", "name": name, "site": "Deezer"});
    let mock = Router::new()
        .route(
            "/v1/search",
            get(
                move |Query(q): Query<std::collections::HashMap<String, String>>| {
                    let items = match (
                        q.get("q"),
                        q.get("tags").map(String::as_str),
                        q.get("match").map(String::as_str),
                    ) {
                        (Some(_), _, _) => vec![],
                        (None, Some("chill"), None) => vec![card("1", "Tagged Only")],
                        (None, Some("chill,90s"), Some("all")) => vec![card("2", "Both Tags")],
                        _ => vec![],
                    };
                    async move { Json(serde_json::json!({"items": items})) }
                },
            ),
        )
        .route(
            "/nexus/v0/search/tags/by_prefix/{p}",
            get(|| async { Json(serde_json::json!(["chill", "chicago"])) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let tid = {
        let lib = s.library.lock().unwrap();
        let mut tr = untagged_track(dir.path().join("c.flac"), "Calm Song", "Someone");
        tr.canonical = Some((
            pm_model::MusicUri::Isrc {
                isrc: pm_model::Isrc::parse("USAAA1111111").unwrap(),
            },
            pm_model::Confidence::TaggedIsrc,
        ));
        lib.upsert_track(&tr).unwrap().0
    };
    let app = router(s.clone());
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": tid, "label": "chill"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let lines = |app: Router, uri: String| async move {
        let resp = app
            .oneshot(
                axum::http::Request::get(uri)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        String::from_utf8_lossy(&body)
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .filter(|v| v.get("source").is_some())
            .collect::<Vec<_>>()
    };
    let ans = lines(app.clone(), "/v1/search?q=chill&in=pubky".into()).await;
    let pubky = ans
        .iter()
        .find(|a| a["source"] == "pubky")
        .expect("pubky answered");
    assert_eq!(pubky["hits"][0]["title"], "Tagged Only", "{pubky}");
    assert_eq!(pubky["hits"][0]["tagged"], "#chill");
    let ans = lines(app.clone(), "/v1/search?q=%23chill%20%2390s".into()).await;
    let srcs: Vec<&str> = ans.iter().filter_map(|a| a["source"].as_str()).collect();
    // tags only: the library, Pubky's cards and posts carrying the tag
    assert!(
        srcs.iter()
            .all(|x| *x == "library" || *x == "pubky" || *x == "posts"),
        "{srcs:?}"
    );
    let pubky = ans.iter().find(|a| a["source"] == "pubky").unwrap();
    assert_eq!(pubky["hits"][0]["title"], "Both Tags", "{pubky}");
    let ans = lines(app.clone(), "/v1/search?q=%23chill".into()).await;
    let lib = ans.iter().find(|a| a["source"] == "library").unwrap();
    assert_eq!(
        lib["hits"][0]["title"], "Calm Song",
        "your own tag, offline: {lib}"
    );
    let (_, sug) = call(&app, "GET", "/v1/search/tags?prefix=chi", None).await;
    assert_eq!(sug["mine"][0]["label"], "chill", "{sug}");
    assert_eq!(sug["others"], serde_json::json!(["chicago"]));
}

/// A pasted link on a Pinakes without `by-uri` (it answers 400): the card comes from `lookup`
/// with the "also on" list it carries, in two requests, not three.
#[tokio::test]
async fn a_pasted_link_on_a_pinakes_without_by_uri_takes_two_requests() {
    let seen: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    const LINK: &str = "https://open.spotify.com/track/2Foc5Q5nqNiosCNqttzHof";
    let (s1, s2, s3) = (seen.clone(), seen.clone(), seen.clone());
    let mock = Router::new()
        .route(
            "/v1/resources/lookup",
            post(move |Json(body): Json<serde_json::Value>| {
                s1.lock().unwrap().push(format!("lookup {}", body["uris"]));
                async move {
                    Json(serde_json::json!([{
                        "id": "r1", "uri": LINK, "status": "ok", "type": "MusicRecording", "name": "Get Lucky", "site": "Spotify",
                        "also_on": [{"uri": "https://tidal.com/track/20115557", "site": "TIDAL"}]
                    }]))
                }
            }),
        )
        // (an old daemon reads "by-uri" as a resource id)
        .route(
            "/v1/resources/{id}",
            get(move |axum::extract::Path(id): axum::extract::Path<String>| {
                s2.lock().unwrap().push(format!("resource {id}"));
                async move {
                    (
                        StatusCode::BAD_REQUEST,
                        Json(serde_json::json!({"error": "invalid resource ID"})),
                    )
                }
            }),
        )
        .route(
            "/v1/search",
            get(move || {
                s3.lock().unwrap().push("search".to_string());
                async move { Json(serde_json::json!({"items": []})) }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let resp = router(s.clone())
        .oneshot(
            axum::http::Request::get(
                "/v1/search?q=https%3A%2F%2Fopen.spotify.com%2Ftrack%2F2Foc5Q5nqNiosCNqttzHof&in=pubky",
            )
            .body(axum::body::Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let a = String::from_utf8_lossy(&body)
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .find(|v| v["source"] == "pubky")
        .expect("pubky answered");
    assert_eq!(a["status"], "ok", "{a}");
    assert_eq!(a["hits"][0]["title"], "Get Lucky", "{a}");
    assert_eq!(a["hits"][0]["exact"], true, "{a}");
    assert_eq!(a["hits"][0]["also"], serde_json::json!(["TIDAL"]), "{a}");
    let reqs = seen.lock().unwrap().clone();
    assert_eq!(
        reqs,
        vec!["resource by-uri".to_string(), format!("lookup [\"{LINK}\"]")],
        "by-uri refused, then one lookup"
    );
}

/// Profiles (STEWARD-UX-PEOPLE.md): cards in one batch, a person's page with what they
/// tagged, avatars served by the node, and the faces behind a song's tags.
#[tokio::test]
async fn profiles_come_from_nexus_and_tags_show_faces() {
    const A: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    const B: &str = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let batches = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let b2 = batches.clone();
    let user = |id: &str| serde_json::json!({"details": {"id": id, "name": "John", "bio": "music", "image": format!("pubky://{id}/pub/pubky.app/files/1"), "links": [{"title": "web", "url": "https://synonym.to"}]}, "counts": {"followers": 3, "following": 2}});
    let mock = Router::new()
        .route(
            "/nexus/v0/stream/users/by_ids",
            post(move |Json(b): Json<serde_json::Value>| {
                b2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                async move { Json(serde_json::Value::Array(ids.iter().filter(|i| *i == A).map(|i| user(i)).collect())) }
            }),
        )
        .route("/nexus/v0/user/{id}", get(move |Path(id): Path<String>| async move { Json(user(&id)) }))
        .route("/nexus/static/avatar/{id}", get(|| async { ([(header::CONTENT_TYPE, "image/png")], vec![0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3]) }))
        .route(
            "/nexus/v0/resource/by-uri",
            get(|| async { Json(serde_json::json!({"resource": {"id": "r1", "uri": "https://musicbrainz.org/isrc/USAAA1111111"}, "tags": [{"label": "chill", "taggers": [A, B], "taggers_count": 2}]})) }),
        )
        .route(
            "/v1/search",
            get(|Query(q): Query<std::collections::HashMap<String, String>>| async move {
                assert_eq!(q.get("author").map(String::as_str), Some(A));
                Json(serde_json::json!({"items": [{"id": "c1", "uri": "https://www.deezer.com/track/9", "status": "ok", "type": "MusicRecording", "name": "Calm Song", "site": "Deezer"}],
                    "facets": {"tags": [{"label": "chill", "count": 4}]}}))
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let (st, cards) = call(&app, "GET", &format!("/v1/profiles?ids={A},{B},nonsense"), None).await;
    assert_eq!(st, StatusCode::OK, "{cards}");
    assert_eq!(cards[0]["name"], "John");
    assert_eq!(cards[0]["avatar"], format!("/v1/profiles/{A}/avatar"));
    assert_eq!(cards[1]["name"], "pxnu…i1jy", "not indexed: a short key");
    assert_eq!(cards[1]["known"], false);
    assert_eq!(cards.as_array().unwrap().len(), 2, "invalid keys are dropped");
    // Cached: a second ask makes no call
    call(&app, "GET", &format!("/v1/profiles?ids={A},{B}"), None).await;
    assert_eq!(batches.load(std::sync::atomic::Ordering::SeqCst), 1);
    let (_, pg) = call(&app, "GET", &format!("/v1/profiles/{A}"), None).await;
    assert_eq!(pg["bio"], "music");
    assert_eq!(pg["tags"][0][0], "chill");
    assert_eq!(pg["tagged"][0]["title"], "Calm Song");
    assert_eq!(pg["profile_url"], format!("https://pubky.app/profile/{A}"));
    let req = Request::builder()
        .uri(format!("/v1/profiles/{A}/avatar"))
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.headers()["content-type"], "image/png");
    assert!(
        dir.path().join("art/people").join(A).is_file(),
        "kept on the node"
    );
    // Following needs a Pubky sign-in
    let (st, _) = call(&app, "PUT", &format!("/v1/profiles/{A}/follow"), None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
    // The faces behind a tag
    let (_, op) = call(
        &app,
        "GET",
        "/v1/discover/uri?uri=https%3A%2F%2Fmusicbrainz.org%2Fisrc%2FUSAAA1111111",
        None,
    )
    .await;
    assert_eq!(op["faces"]["chill"], serde_json::json!([A, B]), "{op}");
}

/// Smart playlists (UX review #9): rules over genre, year, favourites, plays and your tags,
/// all or any, previewed while editing, saved, and worked out again each time.
#[tokio::test]
async fn smart_playlists_pick_songs_by_rules() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let ids: Vec<i64> = {
        let lib = s.library.lock().unwrap();
        let mut out = Vec::new();
        for (i, (title, genre, year)) in [
            ("Calm", "Ambient", 1995),
            ("Fast", "Techno", 2020),
            ("Faster", "Techno", 2005),
        ]
        .iter()
        .enumerate()
        {
            let mut t = untagged_track(dir.path().join(format!("{i}.flac")), title, "Someone");
            t.genres = vec![genre.to_string()];
            t.duration_ms = Some(200_000);
            t.album = Some(pm_model::Album {
                id: None,
                title: format!("Album {i}"),
                album_artist: Some("Someone".into()),
                release_mbid: None,
                release_group_mbid: None,
                year: Some(*year),
                upc: None,
                total_discs: None,
            });
            t.canonical = Some((
                pm_model::MusicUri::Isrc {
                    isrc: pm_model::Isrc::parse(&format!("USAAA111111{i}")).unwrap(),
                },
                pm_model::Confidence::TaggedIsrc,
            ));
            out.push(lib.upsert_track(&t).unwrap().0);
        }
        lib.record_play(TrackId(out[2]), Some("z")).unwrap();
        lib.record_play(TrackId(out[2]), Some("z")).unwrap();
        out
    };
    let app = router(s.clone());
    call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"track_id": ids[1]})),
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": ids[0], "label": "sleep"})),
    )
    .await;
    let titles = |v: &serde_json::Value| -> Vec<String> {
        let mut t: Vec<String> = v["tracks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["title"].as_str().unwrap().to_string())
            .collect();
        t.sort();
        t
    };
    let (st, r) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"rules": [{"field": "genre", "op": "is", "value": "techno"}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(titles(&r), ["Fast", "Faster"]);
    let (_, r) = call(&app, "POST", "/v1/smart/preview", Some(serde_json::json!({"rules": [{"field": "genre", "value": "techno"}, {"field": "bookmark", "value": true}]}))).await;
    assert_eq!(titles(&r), ["Fast"], "all rules");
    // A rule saved under the older name still works
    let (_, r) = call(&app, "POST", "/v1/smart/preview", Some(serde_json::json!({"rules": [{"field": "genre", "value": "techno"}, {"field": "favourite", "value": true}]}))).await;
    assert_eq!(titles(&r), ["Fast"], "favourite is bookmark");
    let (_, r) = call(&app, "POST", "/v1/smart/preview", Some(serde_json::json!({"matches": "any", "rules": [{"field": "tag", "value": "#sleep"}, {"field": "plays", "op": "at_least", "value": 2}]}))).await;
    assert_eq!(titles(&r), ["Calm", "Faster"], "any rule");
    let (_, r) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"rules": [{"field": "year", "op": "between", "value": 2000, "to": 2010}]})),
    )
    .await;
    assert_eq!(titles(&r), ["Faster"]);
    let (st, _) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"rules": []})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, p) = call(&app, "POST", "/v1/smart", Some(serde_json::json!({"name": "Techno", "rules": [{"field": "genre", "value": "techno"}], "sort": "most_played"}))).await;
    assert_eq!(st, StatusCode::OK, "{p}");
    let id = p["id"].as_str().unwrap().to_string();
    let (_, list) = call(&app, "GET", "/v1/smart", None).await;
    assert_eq!(list[0]["name"], "Techno");
    let (_, t) = call(&app, "GET", &format!("/v1/smart/{id}/tracks"), None).await;
    assert_eq!(t["tracks"][0]["title"], "Faster", "most played first: {t}");
    assert_eq!(t["matched"], 2);
    let (st, _) = call(&app, "DELETE", &format!("/v1/smart/{id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, list) = call(&app, "GET", "/v1/smart", None).await;
    assert!(list.as_array().unwrap().is_empty());
    // Seeds: the playlist grows from songs like the seed (same genre first), the seed itself first
    let (st, r) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"seeds": [{"kind": "track", "id": ids[1]}], "sort": "title"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        titles(&r),
        ["Calm", "Fast", "Faster"],
        "the whole library is reachable through genre, then artist: {r}"
    );
    // Exclusions: a genre, recently played songs, a song
    let (_, r) = call(&app, "POST", "/v1/smart/preview", Some(serde_json::json!({"seeds": [{"kind": "track", "id": ids[1]}], "exclude": {"genres": ["ambient"]}}))).await;
    assert_eq!(titles(&r), ["Fast", "Faster"]);
    let (_, r) = call(&app, "POST", "/v1/smart/preview", Some(serde_json::json!({"seeds": [{"kind": "track", "id": ids[1]}], "exclude": {"played_within_days": 1}}))).await;
    assert_eq!(titles(&r), ["Calm", "Fast"], "Faster was played today");
    let (_, r) = call(&app, "POST", "/v1/smart/preview", Some(serde_json::json!({"seeds": [{"kind": "track", "id": ids[1]}], "exclude": {"tracks": [ids[0]], "artists": ["nobody"]}}))).await;
    assert_eq!(titles(&r), ["Fast", "Faster"]);
    // Rules still narrow a seeded pool; a length in minutes caps it
    let (_, r) = call(&app, "POST", "/v1/smart/preview", Some(serde_json::json!({"seeds": [{"kind": "track", "id": ids[1]}], "rules": [{"field": "favourite", "value": true}]}))).await;
    assert_eq!(titles(&r), ["Fast"]);
    let (_, r) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"seeds": [{"kind": "track", "id": ids[1]}], "minutes": 1, "sort": "title"})),
    )
    .await;
    assert_eq!(
        r["tracks"].as_array().unwrap().len(),
        1,
        "one song fills a minute when lengths are unknown: {r}"
    );
    assert_eq!(r["matched"], 3);
    // An artist seed, and a bad kind
    let aid = s
        .library
        .lock()
        .unwrap()
        .list_artists()
        .unwrap()
        .into_iter()
        .find(|a| a.name == "Someone")
        .unwrap()
        .id;
    let (_, r) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"seeds": [{"kind": "artist", "id": aid}]})),
    )
    .await;
    assert_eq!(titles(&r), ["Calm", "Fast", "Faster"]);
    let (st, _) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"seeds": [{"kind": "mood", "id": 1}]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    // Saved with its seeds and exclusions
    let (st, p) = call(&app, "POST", "/v1/smart", Some(serde_json::json!({"name": "Like Fast", "seeds": [{"kind": "track", "id": ids[1], "label": "Fast"}], "exclude": {"genres": ["ambient"]}, "minutes": 90}))).await;
    assert_eq!(st, StatusCode::OK, "{p}");
    assert_eq!(
        (
            p["seeds"][0]["label"].clone(),
            p["minutes"].clone(),
            p["exclude"]["genres"][0].clone()
        ),
        (
            serde_json::json!("Fast"),
            serde_json::json!(90),
            serde_json::json!("ambient")
        )
    );
    let (_, t) = call(
        &app,
        "GET",
        &format!("/v1/smart/{}/tracks", p["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(titles(&t), ["Fast", "Faster"]);
}

/// One search, streamed per source: the library answers first, a slow
/// source still arrives, a failing one reports itself without holding
/// the others back, and a second ask comes from the cache.
#[tokio::test]
async fn search_streams_each_source_as_it_answers() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let track = serde_json::json!({"id": 3135556, "title": "Bohemian Rhapsody", "isrc": "GBUM71029604", "duration": 355, "preview": "http://x/p.mp3",
        "artist": {"id": 412, "name": "Queen"}, "album": {"id": 1, "title": "A Night at the Opera", "cover_medium": "http://img/o.jpg"}});
    let mock = Router::new()
        .route(
            "/search/track",
            get(move || {
                let t = track.clone();
                async move {
                    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    Json(serde_json::json!({"data": [t]}))
                }
            }),
        )
        .route(
            "/search/album",
            get(|| async { Json(serde_json::json!({"data": []})) }),
        )
        .route(
            "/search/artist",
            get(|| async { Json(serde_json::json!({"data": []})) }),
        )
        .route(
            "/v1/search",
            get(|| async {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    r#"{"error":"index rebuilding"}"#,
                )
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    *s.deezer_base.write().unwrap() = format!("http://127.0.0.1:{port}");
    {
        let lib = s.library.lock().unwrap();
        lib.upsert_track(&untagged_track(
            dir.path().join("b.flac"),
            "Bohemian Rhapsody",
            "Queen",
        ))
        .unwrap();
    }
    let app = router(s.clone());
    let ask = |app: Router| async move {
        let resp = app
            .oneshot(
                axum::http::Request::get("/v1/search?q=bohemian")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.headers()["content-type"], "application/x-ndjson");
        let body = http_body_util::BodyExt::collect(resp.into_body())
            .await
            .unwrap()
            .to_bytes();
        String::from_utf8(body.to_vec())
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<search::SourceAnswer>(l).unwrap())
            .collect::<Vec<_>>()
    };
    let lines = ask(app.clone()).await;
    let order: Vec<&str> = lines.iter().map(|a| a.source.as_str()).collect();
    // people and posts (Nexus) answer too; the three this test watches are the rest
    let core: Vec<&str> = order
        .iter()
        .copied()
        .filter(|s| *s != "people" && *s != "posts")
        .collect();
    assert_eq!(core.len(), 3, "{order:?}");
    assert_eq!(order[0], "library", "the library answers first: {order:?}");
    let lib = &lines[0];
    assert_eq!(lib.status, "ok");
    assert_eq!(lib.hits[0].kind, "song");
    assert_eq!(lib.hits[0].title, "Bohemian Rhapsody");
    let dz = lines.iter().find(|a| a.source == "deezer").unwrap();
    assert_eq!(dz.status, "ok");
    assert!(dz.ms >= 500, "the slow source: {} ms", dz.ms);
    assert_eq!(
        dz.hits[0].keys,
        vec![
            "isrc:GBUM71029604".to_string(),
            "link:https://www.deezer.com/track/3135556".to_string()
        ],
        "rows merge by ISRC, or by the song's own page"
    );
    assert_eq!(dz.hits[0].uri.as_deref(), Some("deezer:track:3135556"));
    let pk = lines.iter().find(|a| a.source == "pubky").unwrap();
    assert_eq!(pk.status, "error", "{pk:?}");
    assert!(pk.error.as_deref().unwrap().contains("index rebuilding"));
    // Scoped to one source, and cached the second time.
    let again = ask(app.clone()).await;
    assert!(again.iter().find(|a| a.source == "deezer").unwrap().cached);
    let resp = app
        .oneshot(
            axum::http::Request::get("/v1/search?q=bohemian&in=library")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let body = http_body_util::BodyExt::collect(resp.into_body())
        .await
        .unwrap()
        .to_bytes();
    assert_eq!(
        String::from_utf8_lossy(&body).lines().count(),
        1,
        "in=library asks only the library"
    );
}

/// Home: one Pinakes call per section; empty sections say why, a failing
/// one carries its own error, signed-out and city-less sections ask for
/// what they need, and a tag page returns co-tags.
#[tokio::test]
async fn home_sections_answer_items_reasons_or_their_own_error() {
    let chart = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-pubky/tests/fixtures/pinakes/music/search-trending-tracks-7d.json"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new()
        .route(
            "/v1/search",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| {
                let chart = chart.clone();
                async move {
                    let t = q.get("type").map(String::as_str);
                    let body = match (t, q.get("sort").map(String::as_str), q.get("facet").map(String::as_str)) {
                        (Some("MusicRecording"), Some("trending"), _) => chart,
                        (Some("MusicAlbum"), Some("trending"), _) => r#"{"items":[],"cursor":null}"#.into(),
                        (Some("MusicGroup"), _, _) => return (StatusCode::INTERNAL_SERVER_ERROR, r#"{"error":"index rebuilding"}"#.to_string()),
                        (Some("MusicRecording"), None, Some("tags")) => r#"{"items":[],"facets":{"tags":[{"label":"hip-hop","count":12},{"label":"german","count":4}]}}"#.into(),
                        (None, None, Some("tags")) => r#"{"items":[],"facets":{"tags":[{"label":"hip-hop","count":12},{"label":"rap","count":7}]}}"#.into(),
                        _ => r#"{"items":[]}"#.into(),
                    };
                    (StatusCode::OK, body)
                }
            }),
        )
        .route(
            "/search",
            get(|| async { Json(serde_json::json!([{"name": "Zürich", "lat": "47.3744", "lon": "8.5410"}])) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    *s.nominatim_base.write().unwrap() = format!("http://127.0.0.1:{port}");
    let app = router(s.clone());
    let (st, songs) = call(&app, "GET", "/v1/home/trending-songs?window=7d", None).await;
    assert_eq!(st, StatusCode::OK, "{songs}");
    // The recorded chart without exact shared MBIDs/ISRCs keeps entries separate (never joined by title/artist).
    let items = songs["items"].as_array().unwrap();
    assert_eq!(items.len(), 8, "{songs}");
    assert_eq!(
        items
            .iter()
            .map(|i| i["versions"].as_u64().unwrap_or(0))
            .sum::<u64>(),
        0
    );
    assert!(songs["note"].is_null());
    let (_, albums) = call(&app, "GET", "/v1/home/trending-albums", None).await;
    assert!(albums["items"].as_array().unwrap().is_empty());
    assert_eq!(albums["note"], "No albums were tagged in this window.");
    let (st, artists) = call(&app, "GET", "/v1/home/trending-artists", None).await;
    assert_eq!(
        st,
        StatusCode::OK,
        "a failing section is still a 200 with its own error"
    );
    assert!(
        artists["error"]
            .as_str()
            .is_some_and(|e| e.contains("Pubky did not answer") && !e.contains("127.0.0.1")),
        "{artists}"
    );
    let (_, following) = call(&app, "GET", "/v1/home/following", None).await;
    assert_eq!(following["needs"], "pubky", "signed out: {following}");
    let (_, tags) = call(&app, "GET", "/v1/home/tags", None).await;
    assert_eq!(tags["tags"][0][0], "hip-hop");
    let (_, concerts) = call(&app, "GET", "/v1/home/concerts", None).await;
    assert_eq!(concerts["needs"], "location");
    let (st, loc) = call(
        &app,
        "PUT",
        "/v1/home/location",
        Some(serde_json::json!({"city": "Zurich"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{loc}");
    assert_eq!(loc["label"], "Zürich");
    let (_, concerts) = call(&app, "GET", "/v1/home/concerts", None).await;
    assert_eq!(concerts["note"], "No concerts near you in the next 30 days.");
    let (_, tag) = call(&app, "GET", "/v1/home/tag?labels=hip-hop", None).await;
    assert_eq!(tag["tags"][1][0], "rap", "co-tags on the tag page: {tag}");
    let (st, _) = call(&app, "GET", "/v1/home/nope", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

#[test]
fn service_links_are_recognised() {
    use discover::service_link;
    let l = service_link("https://tidal.com/album/495402659", true).unwrap();
    assert_eq!(
        (l.service, l.kind, l.id.as_str()),
        ("tidal", "album", "495402659")
    );
    let l = service_link("https://www.deezer.com/en/track/4329888262", false).unwrap();
    assert_eq!((l.service, l.kind), ("deezer", "track"));
    let l = service_link("https://open.spotify.com/track/2OBofMJx94NryV2SK8p8Zf", false).unwrap();
    assert_eq!(
        (l.service, l.kind, l.id.as_str()),
        ("spotify", "track", "2OBofMJx94NryV2SK8p8Zf")
    );
    let l = service_link("https://www.qobuz.com/gb-en/interpreter/daft-punk/12345", false).unwrap();
    assert_eq!((l.service, l.kind, l.id.as_str()), ("qobuz", "artist", "12345"));
    let l = service_link(
        "https://www.qobuz.com/gb-en/album/discovery-daft-punk/0724384960650",
        false,
    )
    .unwrap();
    assert_eq!(
        (l.service, l.kind, l.id.as_str()),
        ("qobuz", "album", "0724384960650")
    );
    assert!(service_link(
        "https://www.qobuz.com/gb-en/interpreter/daft-punk/download-streaming-albums",
        false
    )
    .is_none());
    assert!(service_link(
        "https://www.qobuz.com/gb-en/album/discovery/0724384960650/tracks",
        false
    )
    .is_none());
    assert!(service_link(
        "https://www.qobuz.com/album/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        false
    )
    .is_none());
    assert_eq!(
        discover::playable_uri("https://www.qobuz.com/gb-en/track/one/55").as_deref(),
        Some("qobuz:track:55")
    );
    assert_eq!(
        discover::site_of("https://m.youtube.com/watch?v=dQw4w9WgXcQ").as_deref(),
        Some("YouTube")
    );
    // The same table as the web UI's and the phone's
    let rows: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../../tools/service-links.json")).unwrap();
    for r in rows {
        let url = r["url"].as_str().unwrap();
        let (kind, id) = (r["kind"].as_str(), r["id"].as_str());
        let video = (r["service"] == "youtube").then(|| id.unwrap().to_string());
        assert_eq!(discover::youtube_video_id(url), video, "{url}");
        let l = service_link(url, false);
        let got = l.as_ref().map(|l| (l.service, l.kind, l.id.as_str()));
        let want = r["service"].as_str().filter(|x| *x != "youtube");
        assert_eq!(got, want.map(|x| (x, kind.unwrap(), id.unwrap())), "{url}");
    }
    assert!(service_link("https://music.apple.com/us/album/dracula/1830000000", true).is_none());
    assert!(service_link(
        "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69",
        true
    )
    .is_none());
}

/// Pinakes's `also_on` joins the Versions list: every service that has
/// the same recording, tagged links first, Deezer playable as a preview.
#[tokio::test]
async fn versions_include_pinakes_also_on_links() {
    let fixture = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-pubky/tests/fixtures/pinakes/music/search-key-isrc.json"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen2 = seen.clone();
    let mock = Router::new().route(
        "/v1/search",
        get(
            move |Query(q): Query<std::collections::HashMap<String, String>>| {
                let fixture = fixture.clone();
                let seen = seen2.clone();
                async move {
                    seen.lock()
                        .unwrap()
                        .push(q.get("key").cloned().unwrap_or_default());
                    ([(header::CONTENT_TYPE, "application/json")], fixture)
                }
            },
        ),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let tid = {
        let lib = s.library.lock().unwrap();
        let mbid = pm_model::Mbid::parse("b1a9c0e9-d987-4042-ae91-78d6a3267d69").unwrap();
        let t = pm_model::Track {
            id: None,
            title: "Bohemian Rhapsody".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Queen".into(),
                mbid: None,
            }],
            album: None,
            track_no: Some(11),
            disc_no: None,
            duration_ms: Some(355_000),
            file: pm_model::AudioFile {
                path: dir.path().join("bo.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(355_000),
            },
            recording_mbid: Some(mbid),
            isrc: None,
            acoustid: None,
            canonical: Some((
                pm_model::MusicUri::Recording { mbid },
                pm_model::Confidence::TaggedMbid,
            )),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        lib.upsert_track(&t).unwrap().0
    };
    let app = router(s.clone());
    let (st, v) = call(&app, "GET", &format!("/v1/library/tracks/{tid}/versions"), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        ["mbid:b1a9c0e9-d987-4042-ae91-78d6a3267d69"]
    );
    let sources: Vec<&str> = v
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["source"].as_str().unwrap())
        .collect();
    assert!(
        sources.contains(&"spotify") && sources.contains(&"youtube") && sources.contains(&"deezer"),
        "{v}"
    );
    assert!(
        sources.contains(&"tidal"),
        "another TIDAL page is still a version"
    );
    let deezer = v
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["source"] == "deezer")
        .unwrap();
    assert_eq!(deezer["uri"], "deezer:track:4329888262");
    assert_eq!(deezer["label"], "Deezer", "a chip names the source");
    // No page twice, even though every item repeats the group's links.
    let mut urls: Vec<&str> = v
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["url"].as_str().unwrap())
        .collect();
    let n = urls.len();
    urls.sort();
    urls.dedup();
    assert_eq!(urls.len(), n, "{v}");
    assert!(v
        .as_array()
        .unwrap()
        .iter()
        .all(|x| x["source"] != "spotify" || x["uri"].is_null()));
    // Cached: a second read does not ask Pinakes again.
    let _ = call(&app, "GET", &format!("/v1/library/tracks/{tid}/versions"), None).await;
    assert_eq!(seen.lock().unwrap().len(), 1);
}

/// Artist pages fall back to fanart.tv (the project's key) for a portrait and to TheAudioDB for
/// a portrait and a biography when Wikidata and Wikipedia have none.
#[tokio::test]
async fn artist_images_fall_back_to_fanart_and_theaudiodb() {
    let mbid = "056e4f3e-d505-4dad-8ec1-d04f521cbb56";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];
    let b2 = base.clone();
    let mock = Router::new()
        .route(&format!("/ws/2/artist/{mbid}"), get(|| async { Json(serde_json::json!({"id": "x", "relations": []})) }))
        .route(&format!("/v3/music/{mbid}"), get({ let b = b2.clone(); move |q: axum::extract::RawQuery| { let b = b.clone(); async move {
            assert!(q.0.unwrap_or_default().contains("api_key=fanart-test-key"));
            Json(serde_json::json!({"name": "Daft Punk", "artistthumb": [
                {"id": "1", "url": format!("{b}/img/less.png"), "likes": "2"},
                {"id": "2", "url": format!("{b}/img/best.png"), "likes": "7"}]}))
        } } }))
        .route("/api/v1/json/123/artist-mb.php", get(move |q: axum::extract::RawQuery| async move {
            assert!(q.0.unwrap_or_default().contains(&format!("i={mbid}")));
            Json(serde_json::json!({"artists": [{"strArtist": "Daft Punk", "strArtistThumb": format!("{b2}/img/adb.png"), "strBiography": "Daft Punk were a French electronic music duo."}]}))
        }))
        .route("/img/{name}", get({ let png = png.clone(); move |Path(name): Path<String>| { let png = png.clone(); async move {
            assert_eq!(name, "best.png", "the most liked portrait");
            ([(axum::http::header::CONTENT_TYPE, "image/png")], png)
        } } }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut b = s.info_bases.write().unwrap();
        b.musicbrainz = base.clone();
        b.wikidata = "http://127.0.0.1:9".into();
        b.wikipedia = "http://127.0.0.1:9".into();
        b.fanart = base.clone();
        b.audiodb = base.clone();
        b.fanart_key = Some("fanart-test-key".into());
    }
    s.set_contact("tests@example.org").ok();
    let aid = {
        let lib = s.library.lock().unwrap();
        let mut t = untagged_track(dir.path().join("song.flac"), "Song", "Daft Punk");
        t.artists[0].mbid = Some(pm_model::Mbid::parse(mbid).unwrap());
        lib.upsert_track(&t).unwrap();
        lib.list_artists().unwrap()[0].id
    };
    let app = router(s.clone());
    let mut info = serde_json::Value::Null;
    for _ in 0..50 {
        info = call(&app, "GET", &format!("/v1/library/artists/{aid}/info"), None)
            .await
            .1;
        if info["image"] == true || info["bio"].is_string() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(info["image"], true, "{info}");
    assert_eq!(info["image_from"], "fanart.tv");
    assert_eq!(info["bio_from"], "TheAudioDB");
    assert!(
        info["bio"].as_str().unwrap().starts_with("Daft Punk were"),
        "{info}"
    );
    assert!(info["note"].is_null(), "{info}");
    let req = Request::builder()
        .uri(format!("/v1/library/artists/{aid}/image"))
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap()
            .len(),
        11
    );
    assert_eq!(
        artist_info::fanart_thumb(&serde_json::json!({"artistbackground": [{"url": "u", "likes": "1"}]}))
            .as_deref(),
        Some("u")
    );
    assert!(artist_info::fanart_thumb(&serde_json::json!({})).is_none());
}

/// Bookmarks (social v1 naming, 2026-10-26): `/v1/favourites` answers the same as
/// `/v1/bookmarks` for one release, marked deprecated.
#[tokio::test]
async fn favourites_is_a_deprecated_name_for_bookmarks() {
    let dir = tempfile::tempdir().unwrap();
    let app = router(state(dir.path(), None).await);
    let uri = "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    let (st, r) = call(
        &app,
        "PUT",
        "/v1/favourites",
        Some(serde_json::json!({"uri": uri})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        (r["bookmarked"].as_bool(), r["favourite"].as_bool()),
        (Some(true), Some(true))
    );
    let (_, new) = call(&app, "GET", "/v1/bookmarks", None).await;
    let (_, old) = call(&app, "GET", "/v1/favourites", None).await;
    assert_eq!(new, old);
    assert_eq!(new["uris"], serde_json::json!([uri]));
    let get = |path: &'static str| Request::builder().uri(path).body(Body::empty()).unwrap();
    let resp = app.clone().oneshot(get("/v1/favourites")).await.unwrap();
    assert_eq!(resp.headers()["deprecation"], "true");
    assert!(resp.headers()["link"].to_str().unwrap().contains("/v1/bookmarks"));
    let resp = app.clone().oneshot(get("/v1/bookmarks")).await.unwrap();
    assert!(resp.headers().get("deprecation").is_none());
    let (st, r) = call(&app, "DELETE", &format!("/v1/bookmarks?uri={uri}"), None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["bookmarked"], false);
}

/// Comments (TASK-pinakes-social-ux.md B1) are read from Nexus by parent: the item's Resource
/// replies, newest first, with the authors' names; a rating that names the item as its parent
/// is not a comment; an item Nexus doesn't know has none; a comment's replies come by its post.
/// Writing needs a Pubky sign-in (the testnet test covers writing and deleting).
#[tokio::test]
async fn comments_are_read_from_nexus_by_parent() {
    let a = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
    let b = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    let song = "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    let view = |author: &str, id: &str, kind: &str, content: &str, at: i64, replies: u64| {
        serde_json::json!({"details": {"id": id, "author": author, "kind": kind, "content": content,
            "uri": format!("pubky://{author}/pub/social/v1/posts/{id}"), "indexed_at": at,
            "attachments": null}, "counts": {"replies": replies, "tags": 0}, "tags": [],
            "relationships": {"replied": song, "mentioned": []}, "bookmark": null})
    };
    let replies = serde_json::json!([
        view(a, "0034A", "note", "Older", 1_000, 2),
        view(b, "0034C", "note", "Newest", 3_000, 0),
        view(b, "0034R", "rating", "", 2_500, 0),
    ]);
    let thread = serde_json::json!([view(b, "0034D", "note", "A reply", 4_000, 0)]);
    let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = {
        let seen = seen.clone();
        Router::new()
            .route(
                "/nexus/v0/resource/by-uri",
                get(
                    move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                        if q["uri"].contains("b1a9c0e9") {
                            Json(serde_json::json!({"resource": {"id": "r1", "uri": q["uri"]}, "tags": []}))
                                .into_response()
                        } else {
                            (
                                StatusCode::NOT_FOUND,
                                Json(serde_json::json!({"error": "not found"})),
                            )
                                .into_response()
                        }
                    },
                ),
            )
            .route(
                "/nexus/v0/resource/{id}/replies",
                get(move || async move { Json(replies) }),
            )
            .route(
                "/nexus/v0/stream/posts",
                get(
                    move |Query(q): Query<std::collections::HashMap<String, String>>| {
                        let seen = seen.clone();
                        async move {
                            seen.lock()
                                .unwrap()
                                .push(format!("{}/{}/{}", q["source"], q["author_id"], q["post_id"]));
                            Json(thread)
                        }
                    },
                ),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(move || async move { Json(serde_json::json!([{"details": {"id": a, "name": "Ann"}}])) }),
            )
    };
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let q = format!(
        "/v1/comments?uri={}",
        url::form_urlencoded::byte_serialize(song.as_bytes()).collect::<String>()
    );
    let (st, t) = call(&app, "GET", &q, None).await;
    assert_eq!(st, StatusCode::OK, "{t}");
    assert_eq!(t["indexed"], true);
    assert_eq!(t["parent"], song);
    let c = t["comments"].as_array().unwrap();
    assert_eq!(
        c.iter()
            .map(|x| x["content"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Newest", "Older"]
    );
    assert_eq!(c[1]["name"], "Ann");
    assert_eq!(c[1]["replies"], 2);
    assert_eq!(c[1]["post"], format!("pubky://{a}/pub/social/v1/posts/0034A"));
    assert_eq!(c[1]["mine"], false, "not signed in: nothing is mine");
    // A comment's replies, by its post
    let (st, r) = call(
        &app,
        "GET",
        &format!("/v1/comments?post=pubky://{a}/pub/social/v1/posts/0034A"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["comments"][0]["content"], "A reply");
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        [format!("post_replies/{a}/0034A")]
    );
    // An item Nexus has no Resource for has no comments yet
    let (_, none) = call(
        &app,
        "GET",
        "/v1/comments?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F1",
        None,
    )
    .await;
    assert_eq!(
        (
            none["indexed"].as_bool(),
            none["comments"].as_array().map(Vec::len)
        ),
        (Some(true), Some(0))
    );
    // Writing needs a Pubky sign-in; a bad link or a missing item is a 400
    let (st, e) = call(
        &app,
        "POST",
        "/v1/comments",
        Some(serde_json::json!({"uri": song, "content": "Hi"})),
    )
    .await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED, "{e}");
    // "Post about this" too (B2)
    let (st, e) = call(
        &app,
        "POST",
        "/v1/posts",
        Some(serde_json::json!({"uri": song, "content": "Listen"})),
    )
    .await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED, "{e}");
    assert_eq!(
        call(&app, "GET", "/v1/comments", None).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(&app, "GET", "/v1/comments?post=https://example.org/x", None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("/v1/comments?post=pubky://{a}/pub/social/v1/posts/0034A"),
            None
        )
        .await
        .0,
        StatusCode::PRECONDITION_FAILED
    );
}

/// `GET /v1/cards` (TASK-pinakes-social-ux.md B3): the Pinakes card for a collection item the
/// node doesn't play (a web page), with only an http(s) image; a link Pinakes can't read is
/// `unknown`, never an error.
#[tokio::test]
async fn a_web_link_has_its_pinakes_card() {
    // Whether Pinakes was ever asked about an import's search link (it must not be)
    static ASKED_SEARCH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new()
        .route(
            "/v1/resources/by-uri",
            get(
                |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                    if q["uri"].contains("musicbrainz.org/search") {
                        ASKED_SEARCH.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    match q["uri"].as_str() {
                        "https://example.com/liner-notes" => Json(serde_json::json!({
                            "id": "c1", "uri": q["uri"], "status": "ok", "type": "Article",
                            "name": "Liner notes", "description": "How it was made",
                            "image": "https://example.com/cover.jpg", "site": "example.com"
                        }))
                        .into_response(),
                        "https://example.com/odd" => Json(serde_json::json!({
                            "id": "c2", "uri": q["uri"], "status": "ok", "name": "Odd",
                            "image": "javascript:alert(1)"
                        }))
                        .into_response(),
                        _ => (
                            StatusCode::NOT_FOUND,
                            Json(serde_json::json!({"error": "not found"})),
                        )
                            .into_response(),
                    }
                },
            ),
        )
        .route(
            "/v1/resources/lookup",
            post(|body: String| async move {
                if body.contains("musicbrainz.org/search") {
                    ASKED_SEARCH.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                Json(serde_json::json!([]))
            }),
        )
        .route(
            "/v1/resolve",
            post(|body: String| async move {
                if body.contains("musicbrainz.org/search") {
                    ASKED_SEARCH.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(serde_json::json!({"error": "cannot read"})),
                )
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let (st, c) = call(
        &app,
        "GET",
        "/v1/cards?uri=https%3A%2F%2Fexample.com%2Fliner-notes",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{c}");
    assert_eq!(
        c,
        serde_json::json!({"uri": "https://example.com/liner-notes", "status": "found", "kind": "Article",
            "name": "Liner notes", "description": "How it was made",
            "image": "https://example.com/cover.jpg", "site": "example.com"})
    );
    let (_, odd) = call(&app, "GET", "/v1/cards?uri=https%3A%2F%2Fexample.com%2Fodd", None).await;
    assert_eq!(odd["name"], "Odd");
    assert!(odd["image"].is_null(), "only an http(s) image: {odd}");
    let (st, none) = call(
        &app,
        "GET",
        "/v1/cards?uri=https%3A%2F%2Fexample.com%2Fnothing",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{none}");
    assert!(
        matches!(none["status"].as_str(), Some("unknown" | "reading")),
        "{none}"
    );
    assert_eq!(
        call(&app, "GET", "/v1/cards?uri=", None).await.0,
        StatusCode::BAD_REQUEST
    );
    // An import's search link holds a private playlist's words: answered here, never asked of
    // Pinakes (review of #156)
    let search = "https://musicbrainz.org/search?type=recording&query=Nobody+Missing";
    let (st, c) = call(
        &app,
        "GET",
        &format!(
            "/v1/cards?uri={}",
            url::form_urlencoded::byte_serialize(search.as_bytes()).collect::<String>()
        ),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{c}");
    assert_eq!(c, serde_json::json!({"uri": search, "status": "unknown"}));
    // Nor when a playlist that has one is opened: its sources are found without it (review
    // of #156 at ed1ff43: /play-from looked it up, then had Pinakes read it)
    let (st, pl) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({"name": "Imported", "uris": [search, "https://example.com/nothing"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    let (st, pf) = call(&app, "GET", &format!("/v1/playlists/{id}/play-from"), None).await;
    assert_eq!(st, StatusCode::OK, "{pf}");
    assert_eq!(pf["items"].as_array().map(Vec::len), Some(2), "{pf}");
    let (_, _) = call(
        &app,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": [search]})),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !ASKED_SEARCH.load(std::sync::atomic::Ordering::SeqCst),
        "Pinakes saw the search words"
    );
}

/// Smart playlists with tags from the network (TASK-pinakes-social-ux.md E2): `reach` other than
/// `me` asks Pinakes' generic search for music tagged with the tags in that reach, and Nexus by
/// URI for who tagged it (five named, the rest counted, labels in canonical (sorted) order). Items
/// that play here come first; the answer is cached; a personal reach needs a Pubky sign-in; a
/// plain smart playlist is unchanged.
#[tokio::test]
async fn smart_playlists_take_tags_from_the_network() {
    let a = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
    let searches = Arc::new(std::sync::Mutex::new(Vec::<
        std::collections::HashMap<String, String>,
    >::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    // Pinakes down: it answers 503
    let down = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mock = {
        let searches = searches.clone();
        let down = down.clone();
        Router::new()
            .route(
                "/v1/search",
                get(move |Query(q): Query<std::collections::HashMap<String, String>>| {
                    let searches = searches.clone();
                    let down = down.clone();
                    async move {
                        searches.lock().unwrap().push(q);
                        if down.load(std::sync::atomic::Ordering::SeqCst) {
                            return Err(StatusCode::SERVICE_UNAVAILABLE);
                        }
                        Ok(Json(serde_json::json!({"items": [
                            {"id": "c1", "uri": "https://example.org/not-music", "status": "ok", "type": "Article", "name": "Not music"},
                            {"id": "c2", "uri": "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862", "status": "ok", "type": "MusicRecording", "name": "On MusicBrainz", "site": "musicbrainz.org"},
                            {"id": "c3", "uri": "https://tidal.com/track/50850120", "status": "ok", "type": "MusicRecording", "name": "On TIDAL", "site": "tidal.com"}
                        ], "cursor": null})))
                    }
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                    let taggers: Vec<String> = (0..7).map(|i| if i == 0 { a.to_string() } else { format!("tagger{i}") }).collect();
                    Json(serde_json::json!({"resource": {"id": "r", "uri": q["uri"]}, "tags": [
                        {"label": "house", "taggers": [a], "taggers_count": 1, "relationship": false},
                        // Nexus lists some of the taggers; the label says how many there are
                        {"label": "techno", "taggers": taggers, "taggers_count": 9, "relationship": false},
                        {"label": "other", "taggers": ["x"], "taggers_count": 1, "relationship": false}
                    ]}))
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(move || async move { Json(serde_json::json!([{"details": {"id": a, "name": "Ann"}}])) }),
            )
    };
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let rules = serde_json::json!({"reach": "all", "tags": ["Techno", "house"], "network_limit": 5});
    let (st, r) = call(&app, "POST", "/v1/smart/preview", Some(rules.clone())).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let q = searches.lock().unwrap()[0].clone();
    assert_eq!(
        (q["tags"].as_str(), q.get("reach"), q.get("viewer")),
        ("house,techno", None, None),
        "{q:?}"
    );
    let net = r["network"].as_array().unwrap();
    assert_eq!(net.len(), 2, "music cards only: {r}");
    // Nothing is connected here: neither plays, so both are cards, in Pinakes' order
    assert!(net.iter().all(|n| n["plays_from"].is_null()), "{r}");
    let tidal = &net[1];
    assert_eq!(tidal["site"], "tidal.com");
    let by = &tidal["tagged_by"];
    assert_eq!(by.as_array().unwrap().len(), 5);
    assert_eq!(
        tidal["taggers_count"], 9,
        "the label's count, not the listed taggers"
    );
    assert_eq!(
        by[0],
        serde_json::json!({"key": a, "name": "Ann", "labels": ["house", "techno"]})
    );
    assert_eq!(by[1], serde_json::json!({"key": "tagger1", "labels": ["techno"]}));
    assert_eq!(tidal["page"], "https://tidal.com/track/50850120");
    // The same answer again comes from the cache
    call(&app, "POST", "/v1/smart/preview", Some(rules.clone())).await;
    assert_eq!(searches.lock().unwrap().len(), 1);
    // One query, as the feed says (review of #159): with a rule, what the network found meets
    // it too; a card nothing can check it on (no genre known) is left out
    let (st, r) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(
            serde_json::json!({"reach": "all", "tags": ["Techno", "house"], "network_limit": 5,
                                "rules": [{"field": "genre", "value": "techno"}]}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert!(r.get("network").is_none(), "{r}");
    // ...because of the rule, not a failed call (review of #192): the network answered
    assert!(r.get("network_note").is_none(), "{r}");
    assert_eq!(searches.lock().unwrap().len(), 1);
    // Pinakes down once the answer is old: the last answer stays, said to be old (review of
    // #192: the playlist doesn't empty)
    crate::smart_network::age_answers(std::time::Duration::from_secs(600));
    down.store(true, std::sync::atomic::Ordering::SeqCst);
    let (st, r) = call(&app, "POST", "/v1/smart/preview", Some(rules.clone())).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(searches.lock().unwrap().len(), 2, "asked again");
    assert_eq!(r["network"].as_array().map(Vec::len), Some(2), "{r}");
    assert!(r["network_note"].as_str().unwrap().contains("minutes ago"), "{r}");
    down.store(false, std::sync::atomic::Ordering::SeqCst);
    // People you follow need a Pubky sign-in: said in plain words, not an error
    let (st, r) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"reach": "following", "tags": ["techno"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert!(
        r["network_note"].as_str().unwrap().contains("Sign in with Pubky"),
        "{r}"
    );
    // Refused: a network reach without tags, every one of four tags, an unknown reach
    for bad in [
        serde_json::json!({"reach": "friends"}),
        serde_json::json!({"reach": "all", "tags": ["a", "b", "c", "d"], "match": "all"}),
        serde_json::json!({"reach": "nearby", "tags": ["a"]}),
    ] {
        assert_eq!(
            call(&app, "POST", "/v1/smart/preview", Some(bad.clone())).await.0,
            StatusCode::BAD_REQUEST,
            "{bad}"
        );
    }
    // "Just me" with tags is allowed and looks at your own tagged music without calling Pinakes
    let (st, just_me) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"reach": "me", "tags": ["techno"], "rules": [{"field": "genre", "op": "contains", "value": "x"}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{just_me}");
    assert!(
        just_me.get("network").is_none() && just_me.get("network_note").is_none(),
        "{just_me}"
    );
    // A plain smart playlist is as before: no network, nothing new in its answer
    let (st, plain) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"rules": [{"field": "genre", "op": "contains", "value": "techno"}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{plain}");
    assert!(
        plain.get("network").is_none() && plain.get("network_note").is_none(),
        "{plain}"
    );
    // Saving tags from the network writes a music feed: that needs a Pubky sign-in
    let (st, e) = call(
        &app,
        "POST",
        "/v1/smart",
        Some(serde_json::json!({"name": "Techno", "reach": "all", "tags": ["techno"]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "{e}");
    assert!(e["error"].as_str().unwrap().contains("Sign in with Pubky"), "{e}");
}

/// A smart playlist with tags from the network is also a music feed on the owner's homeserver
/// (E2): written on save, rewritten in place on an edit, gone when it goes back to "just me"
/// or is deleted. On a testnet only (`PM_TESTNET=1`).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_network_smart_playlist_is_a_music_feed() {
    if std::env::var("PM_TESTNET").as_deref() != Ok("1") {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
    let pubky = pubky::Pubky::testnet().unwrap();
    let signer = pubky.signer(pubky::Keypair::random());
    let hs = pubky::PublicKey::try_from("8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo").unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(pubky::ClientId::new("pm-api-feeds").unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let homeserver = pm_pubky::homeserver::NodeHomeserver::from_pubky(pubky.clone());
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    s.set_sync(Some(Arc::new(crate::sync::PubkySync::from_session(
        homeserver.clone(),
        session.clone(),
    ))));
    let app = router(s.clone());
    let read = |id: String| {
        let (hs, z32, session) = (homeserver.clone(), z32.clone(), session.clone());
        async move {
            hs.get_bytes(
                &z32,
                &format!("/priv/music/v1/feeds/{id}.json"),
                pm_pubky::Visibility::Private,
                Some(&session),
            )
            .await
            .ok()
            .map(|b| serde_json::from_slice::<pubky_music_specs::MusicFeed>(&b).unwrap())
        }
    };
    let (st, p) = call(
        &app,
        "POST",
        "/v1/smart",
        Some(serde_json::json!({"name": "Techno from friends", "reach": "friends", "tags": ["Techno"], "match": "any",
            "rules": [{"field": "year", "op": "between", "value": 1990, "to": 1999}], "limit": 40})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p}");
    let fid = p["feed"]["id"].as_str().unwrap().to_string();
    assert_eq!(p["feed"]["public"], false);
    assert!(p["feed"]["uri"]
        .as_str()
        .unwrap()
        .ends_with(&format!("/priv/music/v1/feeds/{fid}.json")));
    let f = read(fid.clone()).await.expect("the feed is on the homeserver");
    f.validate(Some(&fid), true).unwrap();
    assert_eq!(f.name, "Techno from friends");
    assert_eq!(f.feed.tags.as_deref(), Some(&["techno".to_string()][..]));
    assert_eq!(serde_json::to_value(&f.feed.reach).unwrap(), "friends");
    assert_eq!(f.feed.rules[0].field, "year");
    assert_eq!(f.feed.limit.as_ref().unwrap().songs, Some(40));
    // An edit rewrites the same feed
    let id = p["id"].as_str().unwrap().to_string();
    let (st, p2) = call(
        &app,
        "PUT",
        &format!("/v1/smart/{id}"),
        Some(serde_json::json!({"name": "Techno from everyone", "reach": "all", "tags": ["techno"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p2}");
    assert_eq!(p2["feed"]["id"], fid.as_str());
    assert_eq!(read(fid.clone()).await.unwrap().name, "Techno from everyone");
    // Back to "just me": the feed goes
    let (st, p3) = call(
        &app,
        "PUT",
        &format!("/v1/smart/{id}"),
        Some(serde_json::json!({"name": "Mine", "rules": [{"field": "genre", "op": "contains", "value": "techno"}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p3}");
    assert!(p3.get("feed").is_none(), "{p3}");
    assert!(read(fid).await.is_none());
    // Deleting one with a feed removes the feed too
    let (_, p4) = call(
        &app,
        "PUT",
        &format!("/v1/smart/{id}"),
        Some(serde_json::json!({"name": "Again", "reach": "all", "tags": ["house"]})),
    )
    .await;
    let fid4 = p4["feed"]["id"].as_str().unwrap().to_string();
    assert!(read(fid4.clone()).await.is_some());
    let (st, _) = call(&app, "DELETE", &format!("/v1/smart/{id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(read(fid4).await.is_none());
}

#[tokio::test]
async fn smart_collections_unify_sources_dedupe_and_play_by_order() {
    crate::service_library::clear_saved_tracks_cache();
    let rec_mbid = "833f00e1-781f-4edd-90e4-e52712618862";
    let canonical = format!("https://musicbrainz.org/recording/{rec_mbid}");
    let isrc_url = "https://musicbrainz.org/isrc/USRC10000001";
    let tidal_url = "https://tidal.com/browse/track/50850120";
    let tidal_alt = "https://tidal.com/track/50850120";
    let qobuz_url = "https://open.qobuz.com/track/90850120";
    let qobuz_play = "https://play.qobuz.com/track/90850120";
    let stream_only_url = "https://tidal.com/track/777777";
    let lookup_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let lookup_calls_srv = lookup_calls.clone();
    let lookup_reqs = Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
    let lookup_reqs_srv = lookup_reqs.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let a = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
    let mock = Router::new()
        .route(
            "/v1/search",
            get(move || async move {
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "items": [
                        {
                            "id": "card-tidal-net",
                            "uri": "https://tidal.com/browse/track/50850120",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Same Song",
                            "description": "Same Artist",
                            "site": "TIDAL",
                            "group": {"id": "grp-1", "size": 3},
                            "also_on": [
                                {"uri": "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862", "site": "musicbrainz.org"},
                                {"uri": "https://open.qobuz.com/track/90850120", "site": "Qobuz"}
                            ]
                        }
                    ],
                    "cursor": null
                })))
            }),
        )
        .route(
            "/nexus/v0/resource/by-uri",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                Json(serde_json::json!({
                    "resource": {"id": "r", "uri": q["uri"]},
                    "tags": [{"label": "netonly", "taggers": [a], "taggers_count": 1, "relationship": false}]
                }))
            }),
        )
        .route(
            "/nexus/v0/stream/users/by_ids",
            post(move || async move { Json(serde_json::json!([{"details": {"id": a, "name": "Ann"}}])) }),
        )
        .route(
            "/v1/resources/lookup",
            post(move |Json(body): Json<serde_json::Value>| {
                let lookup_calls_srv = lookup_calls_srv.clone();
                let lookup_reqs_srv = lookup_reqs_srv.clone();
                async move {
                    lookup_calls_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let uris: Vec<String> = body["uris"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect();
                    lookup_reqs_srv.lock().unwrap().push(uris);
                    Json(serde_json::json!([
                        {
                            "id": "card-tidal",
                            "uri": "https://tidal.com/browse/track/50850120",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Same Song",
                            "description": "Same Artist",
                            "site": "TIDAL",
                            "group": {"id": "grp-1", "size": 3},
                            "also_on": [
                                {"uri": "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862", "site": "musicbrainz.org"},
                                {"uri": "https://open.qobuz.com/track/90850120", "site": "Qobuz"}
                            ]
                        },
                        {
                            "id": "card-stream",
                            "uri": "https://tidal.com/track/777777",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Stream Only",
                            "description": "Stream Artist",
                            "site": "TIDAL"
                        }
                    ]))
                }
            }),
        );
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
    let app = router(s.clone());
    let send = |method: &'static str, uri: String, tok: Option<String>, body: Option<serde_json::Value>| {
        let app = app.clone();
        async move {
            let mut b = Request::builder().method(method).uri(uri);
            if let Some(t) = tok {
                b = b.header("authorization", format!("Bearer {t}"));
            }
            if body.is_some() {
                b = b.header("content-type", "application/json");
            }
            let req = b
                .body(
                    body.map(|v| Body::from(v.to_string()))
                        .unwrap_or_else(Body::empty),
                )
                .unwrap();
            let r = app.oneshot(req).await.unwrap();
            let st = r.status();
            let bytes = r.into_body().collect().await.unwrap().to_bytes();
            (
                st,
                serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default(),
            )
        }
    };

    // Seed one library track with ISRC + canonical MBID + Ambient genre.
    let lib_track = {
        let lib = s.library.lock().unwrap();
        let mut t = pm_model::Track {
            id: None,
            title: "Same Song".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Same Artist".into(),
                mbid: None,
            }],
            album: Some(pm_model::Album {
                id: None,
                title: "Same Album".into(),
                album_artist: None,
                release_mbid: None,
                release_group_mbid: None,
                year: Some(2022),
                upc: None,
                total_discs: None,
            }),
            track_no: Some(1),
            disc_no: None,
            duration_ms: Some(180_000),
            file: pm_model::AudioFile {
                path: dir.path().join("same.flac"),
                size_bytes: 1234,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(180_000),
            },
            recording_mbid: Some(pm_model::Mbid::parse(rec_mbid).unwrap()),
            isrc: Some(pm_model::Isrc::parse("USRC10000001").unwrap()),
            acoustid: None,
            canonical: Some((
                pm_model::MusicUri::parse(&canonical).unwrap(),
                pm_model::Confidence::TaggedMbid,
            )),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec!["Ambient".into()],
        };
        let tid = lib.upsert_track(&t).unwrap();
        t.id = Some(tid);
        // Tag canonical MBID, ISRC URL, duplicate TIDAL URLs (/browse vs /track), duplicate
        // Qobuz URLs (open. vs play.), and a stream-only TIDAL song
        lib.add_tag("t1", &canonical, "night", 1).unwrap();
        lib.add_tag("t1b", isrc_url, "night", 1).unwrap();
        lib.add_tag("t2", tidal_url, "night", 2).unwrap();
        lib.add_tag("t2b", tidal_alt, "night", 2).unwrap();
        lib.add_tag("t3", qobuz_url, "night", 3).unwrap();
        lib.add_tag("t3b", qobuz_play, "night", 3).unwrap();
        // Also tag a second stream-only song with "night" and "streamonly"
        lib.add_tag("t4", stream_only_url, "night", 4).unwrap();
        lib.add_tag("t5", stream_only_url, "streamonly", 6).unwrap();
        // Bookmark ISRC URL -> matches library track locally on reach "me"; pubky:// ignored
        lib.add_bookmark("b1", isrc_url, 5).unwrap();
        lib.add_bookmark(
            "b2",
            "pubky://o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy/pub/pubky.app/posts/p1",
            6,
        )
        .unwrap();
        t
    };

    // 1. Old saved genre-only rule skips non-library bookmarks/tags -> unchecked == 0 (null)
    let (st, r) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"rules": [{"field": "genre", "op": "contains", "value": "amb"}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["matched"], 1, "{r}");
    assert!(
        r["unchecked"].is_null(),
        "pure genre rule skips non-library rows: {r}"
    );
    assert_eq!(r["tracks"][0]["id"], lib_track.id.unwrap().0);

    // 2. "reach: me" merges local canonical + ISRC onto library, dedupes TIDAL/Qobuz URL variants
    //    locally via norm_url/svc key, and NEVER calls Pinakes lookup
    let (st, r) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"reach": "me", "tags": ["night"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        lookup_calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "reach me must make zero Pinakes lookup calls"
    );
    let items = r["items"].as_array().unwrap();
    // 4 distinct local identities: lib+canon+isrc, tidal/50850120, qobuz/90850120, tidal/777777
    assert_eq!(items.len(), 4, "locally deduped items without Pinakes: {r}");
    let lib_item = items.iter().find(|it| it["track_id"].is_number()).unwrap();
    assert_eq!(lib_item["plays_from"]["service"], "library", "{lib_item}");

    // 3. Uncheckable rule ("genre" = Ambient) leaves out the 3 non-library items (unchecked = 3)
    let (st, r) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"reach": "me", "tags": ["night"], "rules": [{"field": "genre", "value": "ambient"}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["matched"], 1, "{r}");
    assert_eq!(r["unchecked"], 3, "{r}");

    // 4. Bookmark rule picks the merged song via its Qobuz bookmark as well
    let (st, r) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"rules": [{"field": "bookmark", "value": true}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["matched"], 1, "{r}");

    // 5. Create smart collection, play on default zone, check owner vs listener vs guest access
    let (st, zones) = send("GET", "/v1/zones".into(), Some("s3cret".into()), None).await;
    assert_eq!(st, StatusCode::OK, "{zones}");
    let zid = zones.as_array().unwrap()[0]["id"].as_str().unwrap().to_string();
    let (st, made) = send(
        "POST",
        "/v1/smart".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"name": "Night", "reach": "me", "tags": ["night"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{made}");
    let sid = made["id"].as_str().unwrap().to_string();
    let (st, played) = send(
        "POST",
        format!("/v1/smart/{sid}/play"),
        Some("s3cret".into()),
        Some(serde_json::json!({"zone": zid})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{played}");
    assert_eq!(played["queued"], 1, "{played}");
    assert_eq!(played["missing"].as_array().unwrap().len(), 3, "{played}");

    // A listener never reads or plays the owner's smart collection (409 until connected, and 404 for owner ids once connected); unauthenticated stays 401
    let key = "tbepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
        )
        .unwrap();
    let ltok = accounts::mint(&s, key).unwrap();
    let (st, need) = send(
        "POST",
        format!("/v1/smart/{sid}/play"),
        Some(ltok.clone()),
        Some(serde_json::json!({"zone": zid})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{need}");
    assert_eq!(need["needs_connect"], true, "{need}");
    let (st, _) = send(
        "POST",
        format!("/v1/smart/{sid}/play"),
        None,
        Some(serde_json::json!({"zone": zid})),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    // Rules-only GET /v1/smart/{id} works for owner and never leaks owner's smart collection to listener
    let (st, got) = send("GET", format!("/v1/smart/{sid}"), Some("s3cret".into()), None).await;
    assert_eq!(st, StatusCode::OK, "{got}");
    assert_eq!(got["name"], "Night");
    assert!(got["items"].is_null());
    let (st, need) = send("GET", format!("/v1/smart/{sid}"), Some(ltok), None).await;
    assert_eq!(st, StatusCode::CONFLICT, "{need}");
    assert_eq!(need["needs_connect"], true, "{need}");
    assert_eq!(
        lookup_calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "all reach=me preview/create/get/play calls must make zero Pinakes lookup calls"
    );

    // 6. Too many duplicate tags is refused cleanly; >20 chars in "me" is refused cleanly;
    //    network reach ("all") unifies via Pinakes also_on across library + TIDAL + Qobuz
    //    without sending library tracks to lookup; Spotify Connect behind library falls back to file.
    let dup_tags: Vec<&str> = std::iter::repeat_n("night", 25).collect();
    let (st, _) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"reach": "me", "tags": dup_tags})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"reach": "me", "tags": ["this-tag-label-is-far-too-long"]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"reach": "me", "tags": ["a", "b", "c", "d", "e", "f"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, net_merged) = send(
        "POST",
        "/v1/smart/preview".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"reach": "all", "tags": ["netonly"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{net_merged}");
    assert_eq!(
        lookup_calls.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "network reach calls Pinakes lookup once"
    );
    let sent_uris = lookup_reqs.lock().unwrap()[0].clone();
    assert!(
        !sent_uris.contains(&canonical),
        "library tracks must not be scanned into Pinakes lookup: {sent_uris:?}"
    );
    let net_items = net_merged["items"].as_array().unwrap();
    let joined = net_items
        .iter()
        .find(|it| it["track_id"].as_i64() == lib_track.id.map(|i| i.0))
        .unwrap_or_else(|| {
            panic!("Pinakes also_on must link network TIDAL card to library song: {net_merged}")
        });
    let srcs: Vec<&str> = joined["sources"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["service"].as_str())
        .collect();
    assert!(srcs.contains(&"library") && srcs.contains(&"tidal"), "{srcs:?}");
    let (st, unplay) = send(
        "POST",
        "/v1/smart".into(),
        Some("s3cret".into()),
        Some(serde_json::json!({"name": "Stream Only", "reach": "me", "tags": ["streamonly"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{unplay}");
    let usid = unplay["id"].as_str().unwrap();
    let (st, _) = send(
        "POST",
        format!("/v1/smart/{usid}/play"),
        Some("s3cret".into()),
        Some(serde_json::json!({"zone": zid})),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Put Spotify ahead of library with Spotify Connect connected and confirm library file plays
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "me.prefs",
            &serde_json::json!({"play_order": ["spotify", "library", "tidal"]}).to_string(),
        )
        .unwrap();
        lib.set_setting(
            "spotify.user",
            &serde_json::json!({"access_token": "t", "expires_at": 4_000_000_000_i64, "user_id": "sp1"})
                .to_string(),
        )
        .unwrap();
        // The library song is on Spotify too, as the node wrote down when it looked the link up
        let mut known = serde_json::json!({"uri": canonical, "title": "Same Song", "kind": "track", "also_on": [
            {"source": "spotify", "id": "track:4uLU6hMCjMI75M1A2tKUQC", "label": "Spotify", "url": "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"}
        ]});
        known["connect"] = serde_json::json!([]);
        lib.set_setting(
            &format!("describe2.{canonical}"),
            &serde_json::json!([1, known]).to_string(),
        )
        .unwrap();
        let streamed = serde_json::json!([1, {"uri": "https://tidal.com/track/777777", "title": "Named Before", "artist": "Kept", "kind": "track", "also_on": []}]);
        lib.set_setting("describe2.https://tidal.com/track/777777", &streamed.to_string())
            .unwrap();
    }
    let (_, seen) = send(
        "GET",
        format!("/v1/smart/{sid}/tracks"),
        Some("s3cret".into()),
        None,
    )
    .await;
    let items = seen["items"].as_array().unwrap();
    let own = items.iter().find(|i| i["track_id"].is_number()).unwrap();
    assert_eq!(
        own["plays_from"]["service"], "spotify",
        "Spotify is first in the order: {own}"
    );
    assert_eq!(own["plays_from"]["mode"], "connect", "{own}");
    assert!(
        items
            .iter()
            .any(|i| i["title"] == "Named Before" && i["artist"] == "Kept"),
        "a tagged link has the name the node knows, without asking anyone: {seen}"
    );
    let (st, played2) = send(
        "POST",
        format!("/v1/smart/{sid}/play"),
        Some("s3cret".into()),
        Some(serde_json::json!({"zone": zid})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{played2}");
    assert_eq!(played2["queued"], 1, "{played2}");
}

#[tokio::test]
async fn smart_collections_keep_distinct_library_files_handle_deleted_cache_and_sort_unknowns_last() {
    crate::service_library::clear_saved_tracks_cache();
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    let app = router(s.clone());
    let shared_isrc = pm_model::Isrc::parse("USRC99990001").unwrap();
    let shared_mbid = pm_model::Mbid::parse("11111111-2222-4333-8444-555555555555").unwrap();
    let make_track = |name: &str, genre: &str, year: i32| pm_model::Track {
        id: None,
        title: name.into(),
        artists: vec![pm_model::Artist {
            id: None,
            name: "Shared Artist".into(),
            mbid: None,
        }],
        album: Some(pm_model::Album {
            id: None,
            title: format!("{name} Album"),
            album_artist: None,
            release_mbid: None,
            release_group_mbid: None,
            year: Some(year),
            upc: None,
            total_discs: None,
        }),
        track_no: Some(1),
        disc_no: None,
        duration_ms: Some(180_000),
        file: pm_model::AudioFile {
            path: dir.path().join(format!("{genre}.flac")),
            size_bytes: 1000,
            mtime_unix: 0,
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(180_000),
        },
        recording_mbid: Some(shared_mbid),
        isrc: Some(shared_isrc.clone()),
        acoustid: None,
        canonical: Some((
            pm_model::MusicUri::parse(
                "https://musicbrainz.org/recording/11111111-2222-4333-8444-555555555555",
            )
            .unwrap(),
            pm_model::Confidence::TaggedMbid,
        )),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec![genre.into()],
    };
    let (id1, id2, del_id) = {
        let lib = s.library.lock().unwrap();
        let id1 = lib
            .upsert_track(&make_track("Zulu Ambient", "Ambient", 2018))
            .unwrap();
        let id2 = lib
            .upsert_track(&make_track("Alpha Techno", "Techno", 2023))
            .unwrap();
        let mut tdel = make_track("Gone Track", "House", 2024);
        tdel.isrc = None;
        tdel.recording_mbid = None;
        tdel.canonical = None;
        tdel.file.path = dir.path().join("gone.flac");
        let id_del = lib.upsert_track(&tdel).unwrap();
        lib.add_tag("tmix1", &format!("library:track:{}", id1.0), "mix", 1)
            .unwrap();
        lib.add_tag("tmix2", &format!("library:track:{}", id2.0), "mix", 2)
            .unwrap();
        lib.add_tag("tmix3", "https://tidal.com/track/888888", "mix", 3)
            .unwrap();
        // Stale cached Pinakes entry with a now-deleted library track snapshot
        let mut deleted_snap = make_track("Gone Track", "House", 2024);
        deleted_snap.id = Some(id_del);
        lib.remove_track(id_del).unwrap();
        let stale_card = serde_json::json!([
            pm_library::db::now_unix(),
            {
                "versions": 0,
                "uri": "https://tidal.com/track/888888",
                "title": "Stream Untitled Fallback",
                "artist": "Stream Artist",
                "in_library": deleted_snap,
                "kind": "track",
                "site": "TIDAL",
                "pinakes_id": "p-gone",
                "also_on": []
            }
        ]);
        lib.set_setting(
            "describe2.https://tidal.com/track/888888",
            &stale_card.to_string(),
        )
        .unwrap();
        (id1.0, id2.0, id_del.0)
    };
    let _ = del_id;

    // Distinct library files with same ISRC/MBID remain separate entries & evaluate rules individually
    let auth = |m: &'static str, p: &'static str, b: Option<serde_json::Value>| {
        let app = app.clone();
        async move {
            let mut req = Request::builder()
                .method(m)
                .uri(p)
                .header("authorization", "Bearer s3cret");
            if b.is_some() {
                req = req.header("content-type", "application/json");
            }
            let r = app
                .oneshot(
                    req.body(b.map(|v| Body::from(v.to_string())).unwrap_or_else(Body::empty))
                        .unwrap(),
                )
                .await
                .unwrap();
            let st = r.status();
            let bytes = r.into_body().collect().await.unwrap().to_bytes();
            (
                st,
                serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default(),
            )
        }
    };
    let (st, r) = auth(
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"reach": "me", "tags": ["mix"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        r["tracks"].as_array().unwrap().len(),
        2,
        "both library files kept: {r}"
    );

    let (st, r) = auth(
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"rules": [{"field": "genre", "value": "techno"}]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["matched"], 1, "{r}");
    assert_eq!(r["tracks"][0]["id"], id2);

    // Exclude genres counts uncheckable streamed song in unchecked and keeps library match
    let (st, r) = auth(
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"reach": "me", "tags": ["mix"], "exclude": {"genres": ["ambient"]}})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["matched"], 1, "{r}");
    assert_eq!(
        r["unchecked"], 1,
        "streamed item counted as unchecked on genre exclusion: {r}"
    );
    assert_eq!(r["tracks"][0]["id"], id2);

    // least_recent and title put library songs (with plays/titles) before unknown/untitled streamed songs
    let (st, r) = auth(
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"reach": "me", "tags": ["mix"], "sort": "least_recent"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let items = r["items"].as_array().unwrap();
    assert_eq!(items.len(), 3, "{r}");
    assert!(
        items[0]["track_id"].is_number() && items[1]["track_id"].is_number(),
        "{r}"
    );
    assert!(
        items[2]["track_id"].is_null(),
        "unknown-play streamed item sorts last: {r}"
    );

    let (st, r) = auth(
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"reach": "me", "tags": ["mix"], "sort": "title"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let items = r["items"].as_array().unwrap();
    assert_eq!(items[0]["track_id"], id2);
    assert_eq!(
        items[1]["title"], "Stream Untitled Fallback",
        "a link has the name the node wrote down, and sorts by it: {r}"
    );
    assert_eq!(items[2]["track_id"], id1);
    let known = {
        let lib = s.library.lock().unwrap();
        let v = lib
            .get_setting("describe2.https://tidal.com/track/888888")
            .unwrap()
            .unwrap();
        lib.delete_setting("describe2.https://tidal.com/track/888888")
            .unwrap();
        v
    };
    let (_, r) = auth(
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({"reach": "me", "tags": ["mix"], "sort": "title"})),
    )
    .await;
    let items = r["items"].as_array().unwrap();
    assert_eq!(items[0]["track_id"], id2);
    assert_eq!(items[1]["track_id"], id1);
    assert!(
        items[2]["track_id"].is_null(),
        "untitled streamed item sorts last: {r}"
    );
    s.library
        .lock()
        .unwrap()
        .set_setting("describe2.https://tidal.com/track/888888", &known)
        .unwrap();

    // Verify via network reach with a "tag" rule (Low 10: ignores network_tags, and ignores deleted cached in_library)
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let a = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
    let mock = Router::new()
        .route(
            "/v1/search",
            get(move || async move {
                Ok::<_, StatusCode>(Json(serde_json::json!({
                    "items": [{"id": "c-gone", "uri": "https://tidal.com/track/888888", "status": "ok", "type": "MusicRecording", "name": "Stream Only", "site": "TIDAL"}],
                    "cursor": null
                })))
            }),
        )
        .route(
            "/nexus/v0/resource/by-uri",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                Json(serde_json::json!({
                    "resource": {"id": "r", "uri": q["uri"]},
                    "tags": [{"label": "ghost", "taggers": [a], "taggers_count": 1, "relationship": false}]
                }))
            }),
        )
        .route(
            "/nexus/v0/stream/users/by_ids",
            post(move || async move { Json(serde_json::json!([{"details": {"id": a, "name": "Ann"}}])) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir2 = tempfile::tempdir().unwrap();
    let s2 = state_with(
        dir2.path(),
        Some("s3cret"),
        pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        },
    )
    .await;
    {
        let lib = s2.library.lock().unwrap();
        let mut tdel = make_track("Gone Track", "House", 2024);
        let id_del = lib.upsert_track(&tdel).unwrap();
        tdel.id = Some(id_del);
        lib.remove_track(id_del).unwrap();
        let stale_card = serde_json::json!([
            pm_library::db::now_unix(),
            {
                "versions": 0,
                "uri": "https://tidal.com/track/888888",
                "title": "Stream Only",
                "artist": "Stream Artist",
                "in_library": tdel,
                "kind": "track",
                "site": "TIDAL",
                "pinakes_id": "p-gone",
                "also_on": []
            }
        ]);
        lib.set_setting(
            "describe2.https://tidal.com/track/888888",
            &stale_card.to_string(),
        )
        .unwrap();
    }
    let app2 = router(s2);
    let (st, r) = {
        let req = Request::builder()
            .method("POST")
            .uri("/v1/smart/preview")
            .header("authorization", "Bearer s3cret")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({"reach": "all", "tags": ["ghost"]}).to_string(),
            ))
            .unwrap();
        let resp = app2.clone().oneshot(req).await.unwrap();
        let st = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (
            st,
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default(),
        )
    };
    assert_eq!(st, StatusCode::OK, "{r}");
    let item = &r["items"][0];
    assert!(
        item["track_id"].is_null(),
        "deleted library track must not resurrect from cache: {item}"
    );
    assert!(
        !item["sites"].as_array().unwrap().iter().any(|x| x == "Library"),
        "{item}"
    );

    // Low 10: rule {field: "tag"} requires user_tags, not network_tags alone
    let (st, r) = {
        let req = Request::builder()
            .method("POST")
            .uri("/v1/smart/preview")
            .header("authorization", "Bearer s3cret")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({"reach": "all", "tags": ["ghost"], "rules": [{"field": "tag", "value": "ghost"}]}).to_string(),
            ))
            .unwrap();
        let resp = app2.clone().oneshot(req).await.unwrap();
        let st = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (
            st,
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default(),
        )
    };
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        r["matched"], 0,
        "network tag alone does not satisfy user tag rule: {r}"
    );
}

#[tokio::test]
async fn discover_play_and_contents_support_qobuz_tracks_and_albums() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    let mock = Router::new()
        .route(
            "/track/get",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                let id: u64 = q
                    .get("track_id")
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(5966783);
                Json(serde_json::json!({
                    "id": id,
                    "title": "Give Life",
                    "track_number": 1,
                    "duration": 275,
                    "performer": {"name": "Daft Artist"},
                    "album": {
                        "id": "0060253780968",
                        "title": "Random Access",
                        "artist": {"id": 99, "name": "Daft Artist"},
                        "released_at": 1368748800
                    }
                }))
            }),
        )
        .route(
            "/album/get",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                let id = q.get("album_id").cloned().unwrap_or_else(|| "0060253780968".into());
                Json(serde_json::json!({
                    "id": id,
                    "title": "Random Access",
                    "artist": {"id": 99, "name": "Daft Artist"},
                    "released_at": 1368748800,
                    "tracks": {
                        "items": [
                            {"id": 5966783, "title": "Give Life", "track_number": 1, "duration": 275, "performer": {"name": "Daft Artist"}}
                        ]
                    }
                }))
            }),
        )
        .route(
            "/artist/get",
            get(move || async move {
                Json(serde_json::json!({
                    "id": 99,
                    "name": "Daft Artist",
                    "albums": {
                        "total": 1,
                        "items": [{"id": "0060253780968", "title": "Random Access", "artist": {"id": 99, "name": "Daft Artist"}, "released_at": 1368748800}]
                    }
                }))
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    crate::qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let lkey = "tbepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
    let s = state(dir.path(), Some("s3cret")).await;
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            crate::qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        let mode = serde_json::json!({"enabled": true, "quality": "max", "session": {"token": "tok-1", "hires": true}}).to_string();
        lib.set_setting(crate::qobuz::STATE_KEY, &mode).unwrap();
        lib.set_setting(&format!("person.{lkey}.{}", crate::qobuz::STATE_KEY), &mode)
            .unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({"people": [{"key": lkey, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
        )
        .unwrap();
    }
    let ltok = accounts::mint(&s, lkey).unwrap();
    let app = router(s);

    for tok in ["s3cret", ltok.as_str()] {
        let req_track = Request::builder()
            .uri("/v1/discover/play?uri=https://open.qobuz.com/track/5966783")
            .header("authorization", format!("Bearer {tok}"))
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req_track).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b["plays_from"]["service"], "qobuz", "{b}");
        assert_eq!(b["items"][0]["uri"], "qobuz:track:5966783", "{b}");

        let req_album = Request::builder()
            .uri("/v1/discover/play?uri=https://open.qobuz.com/album/0060253780968")
            .header("authorization", format!("Bearer {tok}"))
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req_album).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b["items"][0]["uri"], "qobuz:track:5966783", "{b}");

        let req_contents = Request::builder()
            .uri("/v1/discover/contents?uri=https://open.qobuz.com/album/0060253780968")
            .header("authorization", format!("Bearer {tok}"))
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req_contents).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b["tracks"][0]["uri"], "qobuz:track:5966783", "{b}");

        let req_artist = Request::builder()
            .uri("/v1/discover/play?uri=https://open.qobuz.com/artist/99")
            .header("authorization", format!("Bearer {tok}"))
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req_artist).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b["plays_from"]["service"], "qobuz", "{b}");
        assert_eq!(b["items"][0]["uri"], "qobuz:track:5966783", "{b}");
    }
}

/// A Qobuz artist's page lists their top songs, and Play starts those, not the newest album.
#[tokio::test]
async fn a_qobuz_artist_plays_and_lists_the_top_songs() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mock = Router::new()
        .route(
            "/artist/get",
            get(|| async {
                Json(serde_json::json!({
                    "id": 99, "name": "Daft Artist",
                    "albums": {"total": 1, "items": [{"id": "a1", "title": "Newest"}]}
                }))
            }),
        )
        .route(
            "/artist/page",
            get(|| async {
                Json(serde_json::json!({"id": 99, "top_tracks": [{
                    "id": 71, "title": "Most Played", "duration": 200,
                    "artist": {"id": 99, "name": {"display": "Daft Artist"}},
                    "rights": {"streamable": true}, "album": {"id": "a0", "title": "First"}
                }]}))
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    crate::qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    {
        let lib = s.library.lock().unwrap();
        let app = r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#;
        lib.set_setting(crate::qobuz::APP_KEY, app).unwrap();
        let mode = r#"{"enabled": true, "quality": "max", "session": {"token": "tok-1", "hires": true}}"#;
        lib.set_setting(crate::qobuz::STATE_KEY, mode).unwrap();
    }
    let app = router(s);
    for (path, list) in [("play", "items"), ("contents", "tracks")] {
        let req = Request::builder()
            .uri(format!(
                "/v1/discover/{path}?uri=https://open.qobuz.com/artist/99"
            ))
            .header("authorization", "Bearer s3cret")
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b[list][0]["uri"], "qobuz:track:71", "{path}: {b}");
        assert_eq!(b[list][0]["title"], "Most Played", "{path}: {b}");
        assert_eq!(b[list][0]["artist"], "Daft Artist", "{path}: {b}");
    }
}

/// The top songs' call answering 401 is no end of the Qobuz session: Play takes an album's songs.
#[tokio::test]
async fn a_401_from_a_qobuz_artists_top_songs_never_signs_the_person_out() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let refused = || async {
        let body = serde_json::json!({"message": "User authentication is required."});
        (StatusCode::UNAUTHORIZED, Json(body))
    };
    let mock = Router::new()
        .route(
            "/artist/get",
            get(|| async {
                Json(serde_json::json!({
                    "id": 99, "name": "Daft Artist",
                    "albums": {"total": 1, "items": [{"id": "a1", "title": "Newest"}]}
                }))
            }),
        )
        .route("/artist/page", get(refused))
        .route(
            "/album/get",
            get(|| async {
                Json(
                    serde_json::json!({"id": "a1", "title": "Newest", "artist": {"name": "Daft Artist"},
                    "tracks": {"items": [{"id": 81, "title": "Album Song", "duration": 60}]}}),
                )
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    crate::qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    {
        let lib = s.library.lock().unwrap();
        let app = r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#;
        lib.set_setting(crate::qobuz::APP_KEY, app).unwrap();
        let mode = r#"{"enabled": true, "quality": "max", "session": {"token": "tok-1", "hires": true}}"#;
        lib.set_setting(crate::qobuz::STATE_KEY, mode).unwrap();
    }
    let app = router(s.clone());
    for (path, list, uri) in [
        ("contents", "albums", None),
        ("play", "items", Some("qobuz:track:81")),
    ] {
        let req = Request::builder()
            .uri(format!(
                "/v1/discover/{path}?uri=https://open.qobuz.com/artist/99"
            ))
            .header("authorization", "Bearer s3cret")
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{path}");
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b[list].as_array().unwrap().len(), 1, "{path}: {b}");
        assert_eq!(b[list][0]["uri"].as_str(), uri, "{path}: {b}");
        let lib = s.library.lock().unwrap();
        let st = lib.get_setting(crate::qobuz::STATE_KEY).unwrap().unwrap();
        let st: serde_json::Value = serde_json::from_str(&st).unwrap();
        assert_eq!(st["enabled"], true, "{path}: still signed in");
        assert_eq!(st["session"]["token"], "tok-1", "{path}: still signed in");
    }
}

/// A top songs' call that never answers doesn't hold up Play: it takes the songs of an album, one
/// credited to the artist.
#[tokio::test]
async fn a_qobuz_artist_plays_an_album_of_their_own_when_the_top_songs_hang() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mock = Router::new()
        .route(
            "/artist/get",
            get(|| async {
                Json(serde_json::json!({
                    "id": 99, "name": "Daft Artist",
                    "albums": {"total": 2, "items": [
                        {"id": "x9", "title": "Guest On", "artist": {"name": "Someone Else"}},
                        {"id": "a1", "title": "Newest", "artist": {"name": "Daft Artist"}}]}
                }))
            }),
        )
        .route("/artist/page", get(std::future::pending::<StatusCode>))
        .route(
            "/album/get",
            get(|| async {
                Json(
                    serde_json::json!({"id": "a1", "title": "Newest", "artist": {"name": "Daft Artist"},
                    "tracks": {"items": [{"id": 81, "title": "Album Song", "duration": 60}]}}),
                )
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    crate::qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    {
        let lib = s.library.lock().unwrap();
        let app = r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#;
        lib.set_setting(crate::qobuz::APP_KEY, app).unwrap();
        let mode = r#"{"enabled": true, "quality": "max", "session": {"token": "tok-1", "hires": true}}"#;
        lib.set_setting(crate::qobuz::STATE_KEY, mode).unwrap();
    }
    let app = router(s);
    let req = Request::builder()
        .uri("/v1/discover/play?uri=https://open.qobuz.com/artist/99")
        .header("authorization", "Bearer s3cret")
        .body(Body::empty())
        .unwrap();
    let from = std::time::Instant::now();
    let r = app.oneshot(req).await.unwrap();
    assert!(from.elapsed().as_secs() < 12, "{:?}", from.elapsed());
    assert_eq!(r.status(), StatusCode::OK);
    let b: serde_json::Value =
        serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(b["items"][0]["uri"], "qobuz:track:81", "{b}");
}

#[tokio::test]
async fn discover_play_supports_youtube_query_and_short_links() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    let app = router(s.clone());
    for raw in [
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
        "https://youtu.be/dQw4w9WgXcQ?t=42",
    ] {
        let mut q = url::form_urlencoded::Serializer::new(String::new());
        q.append_pair("uri", raw);
        let req = Request::builder()
            .uri(format!("/v1/discover/play?{}", q.finish()))
            .header("authorization", "Bearer s3cret")
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{raw}");
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b["plays_from"]["service"], "youtube", "{b}");
        assert_eq!(b["items"][0]["uri"], "youtube:video:dQw4w9WgXcQ", "{b}");
    }
    s.set_source_enabled(crate::youtube::SOURCE_ID, false).unwrap();
    let req = Request::builder()
        .uri("/v1/discover/play?uri=https%3A%2F%2Fyoutu.be%2FdQw4w9WgXcQ%3Ft%3D42")
        .header("authorization", "Bearer s3cret")
        .body(Body::empty())
        .unwrap();
    let r = app.oneshot(req).await.unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn item_page_resolves_youtube_and_query_service_links() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    let app = router(s.clone());
    for raw in [
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
        "https://youtu.be/dQw4w9WgXcQ?t=42",
        "https://m.youtube.com/watch?v=dQw4w9WgXcQ&si=abc",
    ] {
        let pid = discover::page_id(raw);
        let req = Request::builder()
            .uri(format!("/v1/item/song/{pid}"))
            .header("authorization", "Bearer s3cret")
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{raw}");
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b["plays_from"]["service"], "youtube", "{b}");
        assert_eq!(b["songs"][0]["uri"], "youtube:video:dQw4w9WgXcQ", "{b}");
    }
    // An address kept from before (the whole link in it) is the item's own page; an album's link
    // under /song/ is not the song of that number; a source that is off plays nothing
    let old = |l: &str| {
        use base64::Engine;
        format!("u-{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(l))
    };
    s.set_source_enabled("jamendo", false).unwrap();
    let off = old("https://www.jamendo.com/track/5");
    let album = old("https://tidal.com/album/9?u=1");
    for (id, want, plays) in [
        (
            old("https://youtu.be/dQw4w9WgXcQ?si=secret"),
            "youtube-dQw4w9WgXcQ".to_string(),
            "youtube",
        ),
        (
            old("https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=secret"),
            old("https://music.youtube.com/watch?v=dQw4w9WgXcQ"),
            "youtube",
        ),
        (
            old("https://tidal.com/track/12345?u=1"),
            "tidal-12345".to_string(),
            "",
        ),
        (album.clone(), album, ""),
        (off.clone(), off, ""),
    ] {
        let req = Request::builder()
            .uri(format!("/v1/item/song/{id}"))
            .header("authorization", "Bearer s3cret")
            .body(Body::empty())
            .unwrap();
        let r = app.clone().oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{want}");
        let b: serde_json::Value =
            serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(b["id"], want, "{b}");
        assert!(
            !b.to_string().contains("secret"),
            "a share's code is in the page: {b}"
        );
        assert_eq!(
            b["plays_from"]["service"].as_str().unwrap_or(""),
            plays,
            "{want}: {b}"
        );
    }
    let sp_pid = discover::page_id("https://open.spotify.com/track/2OBofMJx94NryV2SK8p8Zf?si=share123");
    let req = Request::builder()
        .uri(format!("/v1/item/song/{sp_pid}"))
        .header("authorization", "Bearer s3cret")
        .body(Body::empty())
        .unwrap();
    let r = app.clone().oneshot(req).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let b: serde_json::Value =
        serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert!(
        b["plays_note"].as_str().is_some_and(|n| n.contains("Spotify")),
        "query Spotify u- page reaches decide_play: {b}"
    );
    s.set_source_enabled(crate::youtube::SOURCE_ID, false).unwrap();
    let yt_pid = discover::page_id("https://youtu.be/dQw4w9WgXcQ?t=42");
    let req = Request::builder()
        .uri(format!("/v1/item/song/{yt_pid}"))
        .header("authorization", "Bearer s3cret")
        .body(Body::empty())
        .unwrap();
    let r = app.oneshot(req).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let b: serde_json::Value =
        serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert!(b["plays_from"].is_null(), "disabled YouTube must not play: {b}");
    assert!(
        b["plays_note"]
            .as_str()
            .is_some_and(|n| n.contains("YouTube is turned off")),
        "disabled YouTube reports plays_note: {b}"
    );
}

/// About from open sources (F2–F5): the artist's "Also on" from MusicBrainz's links, its
/// Commons picture with author and licence, Wikidata facts with labels and the Wikipedia
/// summary in the reader's language; the album's label, release date and the English article
/// when there is none in that language; the song's work and its article. Cached per language.
#[tokio::test]
async fn library_pages_say_what_open_sources_know_in_the_readers_language() {
    const ARTIST: &str = "2d7f5a4d-6d2e-4f7b-9f6d-3a1c4d5e6f70";
    const GROUP: &str = "0b5d3e2b-4b0c-4d5f-9d4b-1e9a2b3c4d5e";
    const RELEASE: &str = "4f9b7c6f-8f4a-4b9d-9b8f-5c3e6f708192";
    const RECORDING: &str = "5a0c8d7a-9a5b-4c0e-8c9a-6d4f708192a3";
    const WORK: &str = "6b1d9e8b-0b6c-4d1f-9d0b-7e5a8192a3b4";
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let rel = |kind: &str, url: &str| serde_json::json!({"type": kind, "url": {"resource": url}});
    let claim = |v: serde_json::Value| serde_json::json!([{"rank": "normal", "mainsnak": {"datavalue": {"value": v}}}]);
    let item = |q: &str| claim(serde_json::json!({"id": q}));
    let mut answers: std::collections::HashMap<String, serde_json::Value> = std::collections::HashMap::new();
    answers.insert(
        format!("/ws/2/artist/{ARTIST}"),
        serde_json::json!({"relations": [
            rel("wikidata", "https://www.wikidata.org/wiki/Q1"),
            // A direct article with no summary (encoded in the link): the next one is used
            rel("wikipedia", "https://de.wikipedia.org/wiki/Sieben_%C3%84rzte"),
            rel("official homepage", "https://7dollartaxi.example/"),
            rel("free streaming", "https://open.spotify.com/artist/abc"),
            rel("streaming", "https://tidal.com/browse/artist/42"),
        ]}),
    );
    answers.insert("/wiki/Special:EntityData/Q1.json".into(), serde_json::json!({"entities": {"Q1": {
        "claims": {
            "P31": item("Q215380"), "P740": item("Q72"), "P136": item("Q11399"),
            "P527": [{"mainsnak": {"datavalue": {"value": {"id": "Q100"}}}}, {"mainsnak": {"datavalue": {"value": {"id": "Q101"}}}}],
            "P571": claim(serde_json::json!({"time": "+1994-00-00T00:00:00Z"})),
            "P18": claim(serde_json::json!("Taxi Band.jpg"))
        },
        "sitelinks": {"dewiki": {"title": "7 Dollar Taxi (Band)"}, "enwiki": {"title": "7 Dollar Taxi"}}
    }}}));
    answers.insert(
        format!("/ws/2/release-group/{GROUP}"),
        serde_json::json!({
            "first-release-date": "2001-05-04",
            "releases": [{"id": RELEASE, "status": "Official", "date": "2001-05-04"}],
            "relations": [rel("wikidata", "https://www.wikidata.org/wiki/Q2")]
        }),
    );
    answers.insert(
        format!("/ws/2/release/{RELEASE}"),
        serde_json::json!({
            "label-info": [{"label": {"name": "Sound Service"}}],
            "relations": [rel("purchase for download", "https://7dollartaxi.bandcamp.com/album/zahltag"),
                          rel("free streaming", "https://www.deezer.com/album/77")]
        }),
    );
    answers.insert(
        "/wiki/Special:EntityData/Q2.json".into(),
        serde_json::json!({"entities": {"Q2": {
        "claims": {}, "sitelinks": {"enwiki": {"title": "Zahltag (album)"}}}}}),
    );
    answers.insert(
        format!("/ws/2/recording/{RECORDING}"),
        serde_json::json!({"relations": [
        {"type": "performance", "target-type": "work", "work": {"id": WORK, "title": "Taxi"}}]}),
    );
    answers.insert(
        format!("/ws/2/work/{WORK}"),
        serde_json::json!({"relations": [
        rel("wikidata", "https://www.wikidata.org/wiki/Q3")]}),
    );
    answers.insert(
        "/wiki/Special:EntityData/Q3.json".into(),
        serde_json::json!({"entities": {"Q3": {
        "claims": {}, "sitelinks": {"dewiki": {"title": "Taxi (Lied)"}}}}}),
    );
    let answers = Arc::new(answers);
    let asked_titles: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let b2 = base.clone();
    let c2 = calls.clone();
    let mock = Router::new()
        .route("/w/api.php", get(move |Query(q): Query<std::collections::HashMap<String, String>>| {
            let b = b2.clone();
            c2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move {
                if q.get("action").map(String::as_str) == Some("wbgetentities") {
                    assert_eq!(q["languages"], "de|en");
                    let de = |n: &str| serde_json::json!({"labels": {"de": {"value": n}}});
                    return Json(serde_json::json!({"entities": {
                        "Q72": de("Zürich"), "Q11399": de("Rockmusik"), "Q100": de("Anna"),
                        "Q101": {"labels": {"en": {"value": "Ben"}}}}}));
                }
                assert_eq!(q["titles"], "File:Taxi_Band.jpg");
                Json(serde_json::json!({"query": {"pages": {"7": {"imageinfo": [{
                    "thumburl": format!("{b}/img/taxi.jpg"),
                    "descriptionurl": "https://commons.wikimedia.org/wiki/File:Taxi_Band.jpg",
                    "extmetadata": {
                        "Artist": {"value": "<a href=\"//commons.wikimedia.org/wiki/User:Jane\">Jane Doe</a>"},
                        "LicenseShortName": {"value": "CC BY-SA 4.0"},
                        "LicenseUrl": {"value": "https://creativecommons.org/licenses/by-sa/4.0"}
                    }}]}}}}))
            }
        }))
        .route("/api/rest_v1/page/summary/{title}", get({
            let asked = asked_titles.clone();
            move |Path(title): Path<String>| {
                asked.lock().unwrap().push(title.clone());
                async move {
                    let text = match title.as_str() {
                        "7_Dollar_Taxi_(Band)" => "7 Dollar Taxi ist eine Band aus Zürich.",
                        "Zahltag_(album)" => "Zahltag is the first album by 7 Dollar Taxi.",
                        "Taxi_(Lied)" => "Taxi ist ein Lied von 7 Dollar Taxi.",
                        _ => return StatusCode::NOT_FOUND.into_response(),
                    };
                    Json(serde_json::json!({"title": title.replace('_', " "), "extract": text,
                        "content_urls": {"desktop": {"page": format!("https://de.wikipedia.org/wiki/{title}")}}}))
                    .into_response()
                }
            }
        }))
        .route("/img/taxi.jpg", get(|| async { ([(header::CONTENT_TYPE, "image/jpeg")], vec![0xffu8, 0xd8, 0xff, 1, 2, 3]) }))
        .fallback({
            let c = calls.clone();
            move |uri: axum::http::Uri| {
                c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let a = answers.clone();
                async move {
                    match a.get(uri.path()) {
                        Some(v) => Json(v.clone()).into_response(),
                        None => StatusCode::NOT_FOUND.into_response(),
                    }
                }
            }
        });
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut b = s.info_bases.write().unwrap();
        b.musicbrainz = base.clone();
        b.wikidata = base.clone();
        b.wikipedia = base.clone();
        b.commons = base.clone();
        b.fanart_key = None;
        b.audiodb = "http://127.0.0.1:9".into();
        b.wikimedia_interval = std::time::Duration::ZERO;
    }
    let (artist, album, track) = {
        let lib = s.library.lock().unwrap();
        let mut t = untagged_track(dir.path().join("taxi.flac"), "Taxi", "7 Dollar Taxi");
        t.artists[0].mbid = Some(pm_model::Mbid::parse(ARTIST).unwrap());
        t.recording_mbid = Some(pm_model::Mbid::parse(RECORDING).unwrap());
        t.album = Some(pm_model::Album {
            id: None,
            title: "Zahltag".into(),
            album_artist: Some("7 Dollar Taxi".into()),
            release_mbid: Some(pm_model::Mbid::parse(RELEASE).unwrap()),
            release_group_mbid: Some(pm_model::Mbid::parse(GROUP).unwrap()),
            year: Some(2001),
            upc: None,
            total_discs: None,
        });
        let tid = lib.upsert_track(&t).unwrap();
        let t = lib.get_track(tid).unwrap().unwrap();
        (t.artists[0].id.unwrap(), t.album.unwrap().id.unwrap(), tid.0)
    };
    let app = router(s.clone());
    let fact = |p: &serde_json::Value, label: &str| {
        p["about"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["label"] == label)
            .map(|f| f["value"].clone())
    };
    // A page never waits for open sources: it says they are coming, and has them when asked again
    let settled = |path: String, lang: Option<&'static str>| {
        let app = app.clone();
        async move {
            let t = std::time::Instant::now();
            let mut first = None;
            for _ in 0..100 {
                let mut req = Request::builder().uri(path.as_str());
                if let Some(l) = lang {
                    req = req.header(header::ACCEPT_LANGUAGE, l);
                }
                let resp = app
                    .clone()
                    .oneshot(req.body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                assert_eq!(resp.status(), StatusCode::OK);
                let p: serde_json::Value =
                    serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
                first.get_or_insert((p["about_pending"] == true, t.elapsed()));
                if p["about_pending"] != true {
                    return (p, first.unwrap());
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            panic!("{path} never settled");
        }
    };
    let (p, (pending, took)) = settled(format!("/v1/item/artist/lib-{artist}?lang=de-CH"), None).await;
    assert!(pending, "the first answer says About is coming");
    assert!(
        took < std::time::Duration::from_secs(1),
        "and doesn't wait for it: {took:?}"
    );
    // The direct link was asked once, decoded (not "%C3%84" twice over), then the sitelink
    let asked = asked_titles.lock().unwrap().clone();
    assert_eq!(
        asked[..2],
        ["Sieben_Ärzte".to_string(), "7_Dollar_Taxi_(Band)".to_string()],
        "{asked:?}"
    );
    assert_eq!(
        p["about_text"]["text"], "7 Dollar Taxi ist eine Band aus Zürich.",
        "{p}"
    );
    assert_eq!(p["about_text"]["lang"], "de");
    assert_eq!(p["about_text"]["licence"], "CC BY-SA 4.0");
    assert_eq!(p["image"], format!("/v1/library/artists/{artist}/image"));
    assert_eq!(p["image_credit"]["author"], "Jane Doe", "{p}");
    assert_eq!(p["image_credit"]["licence"], "CC BY-SA 4.0");
    assert_eq!(
        p["image_credit"]["file_page"],
        "https://commons.wikimedia.org/wiki/File:Taxi_Band.jpg"
    );
    assert_eq!(fact(&p, "Origin"), Some("Zürich".into()), "{p}");
    assert_eq!(fact(&p, "Active"), Some("since 1994".into()));
    assert_eq!(fact(&p, "Genres"), Some("Rockmusik".into()));
    assert_eq!(
        fact(&p, "Members"),
        Some("Anna, Ben".into()),
        "English where German has no label"
    );
    // In the play-from order, as every page's sources
    let sources = |p: &serde_json::Value| {
        let mut v: Vec<String> = p["also_on"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["source"].as_str().unwrap().to_string())
            .collect();
        v.sort();
        v
    };
    assert_eq!(sources(&p), ["homepage", "spotify", "tidal"], "{p}");
    let tidal = p["also_on"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["source"] == "tidal")
        .unwrap();
    assert_eq!(tidal["id"], "artist:42");
    // The album: no German article, so the English one; label and date from the release
    let (p, _) = settled(format!("/v1/item/album/lib-{album}"), Some("de-DE,de;q=0.9")).await;
    assert_eq!(p["about_text"]["lang"], "en", "{p}");
    assert_eq!(p["blurb"], "Zahltag is the first album by 7 Dollar Taxi.");
    assert_eq!(fact(&p, "Released"), Some("2001-05-04".into()), "{p}");
    assert_eq!(fact(&p, "Label"), Some("Sound Service".into()));
    assert_eq!(sources(&p), ["bandcamp", "deezer"], "{p}");
    // The song: its work's article
    let (p, _) = settled(format!("/v1/item/song/lib-{track}?lang=de"), None).await;
    assert_eq!(
        p["about_text"]["text"], "Taxi ist ein Lied von 7 Dollar Taxi.",
        "{p}"
    );
    assert_eq!(fact(&p, "Work"), Some("Taxi".into()));
    // Cached per language: the same pages again ask nothing
    let asked = calls.load(std::sync::atomic::Ordering::SeqCst);
    let (_, p) = call(
        &app,
        "GET",
        &format!("/v1/item/artist/lib-{artist}?lang=de"),
        None,
    )
    .await;
    assert!(p["about_pending"].is_null(), "cached: {p}");
    call(&app, "GET", &format!("/v1/item/song/lib-{track}?lang=de"), None).await;
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), asked);
}

/// "In collections" (TASK-in-collections-client): the public collections Pinakes says hold
/// the page's link, as a count and the first few, each pointing at its shared-collection
/// page. The card's `collections` count turns the row on (no `/v1/info` flag): a card in no
/// collection never asks for the list, and a card without the count (an older Pinakes) asks
/// and shows nothing when the list is missing. Nothing about bookmarks.
#[tokio::test]
async fn item_pages_name_the_public_collections_holding_them() {
    let fixture: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-pubky/tests/fixtures/pinakes/music/detail-tidal-track-bohemian.json"
        ))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(fixture["collections"], 0, "the live read: in no collection yet");
    // What the mocked Pinakes's card says: `null` drops the field (an older daemon)
    let held_by = Arc::new(std::sync::Mutex::new(serde_json::json!(0)));
    let lists = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let has_route = Arc::new(std::sync::atomic::AtomicBool::new(true));
    const A: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    const B: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new()
        .route(
            "/v1/info",
            // The live limits: no `collection*` key, which must not matter
            get(|| async { Json(serde_json::json!({"version": "test", "api_shape": 2, "limits": {"lookup": 500}})) }),
        )
        .route(
            "/v1/resources/by-uri",
            get({
                let held_by = held_by.clone();
                move || {
                    let mut card = fixture.clone();
                    match held_by.lock().unwrap().clone() {
                        serde_json::Value::Null => {
                            card.as_object_mut().unwrap().remove("collections");
                        }
                        n => card["collections"] = n,
                    }
                    async move { Json(card) }
                }
            }),
        )
        .route(
            "/v1/resources/{id}/collections",
            get({
                let lists = lists.clone();
                let has_route = has_route.clone();
                move |Path(id): Path<String>, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                    let lists = lists.clone();
                    let has_route = has_route.clone();
                    async move {
                        lists.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        assert!(!id.is_empty());
                        assert_eq!(q.get("limit").map(String::as_str), Some("3"), "{q:?}");
                        if !has_route.load(std::sync::atomic::Ordering::SeqCst) {
                            return (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "not found"})));
                        }
                        // Pinakes's page: `{items, cursor}`, no total
                        (StatusCode::OK, Json(serde_json::json!({"items": [
                            {"uri": format!("pubky://{A}/pub/social/v1/posts/0035WKVKQDHSM"), "author": A, "indexed_at": 1700000000000i64},
                            {"uri": format!("pubky://{B}/pub/social/v1/posts/00351MT54YS9G"), "author": B, "indexed_at": 1690000000000i64},
                            {"uri": "not a post", "author": "", "indexed_at": 1680000000000i64},
                        ], "cursor": "next-page"})))
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let id = discover::page_id("https://tidal.com/track/534050211");
    let mut dirs = Vec::new();
    // A fresh node per case, so nothing is cached between them
    let mut extras = || {
        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let path = dir.path().to_path_buf();
        dirs.push(dir);
        let id = id.clone();
        async move {
            let s = state_with(&path, None, pubky).await;
            s.set_contact("test@example.org").unwrap();
            let app = router(s.clone());
            let (st, v) = call(&app, "GET", &format!("/v1/item/song/{id}/extras"), None).await;
            assert_eq!(st, StatusCode::OK, "{v}");
            (app, v)
        }
    };
    // In no collection: no row (the page never says "0 collections") and no list asked for
    let (_, v) = extras().await;
    assert!(v.get("collections").is_none(), "{v}");
    assert_eq!(
        lists.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "a 0 count asks nothing"
    );
    // In five: the row, counted from the card, less the line that isn't a post
    *held_by.lock().unwrap() = serde_json::json!(5);
    let (app, v) = extras().await;
    assert_eq!(lists.load(std::sync::atomic::Ordering::SeqCst), 1);
    let c = &v["collections"];
    assert_eq!(c["count"], 4, "five in all, one line that isn't a post: {v}");
    let items = c["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "a line that is not a post is left out: {v}");
    assert_eq!(items[0]["author"], A);
    assert_eq!(items[0]["id"], "0035WKVKQDHSM");
    assert_eq!(items[0]["mine"], false, "no identity here");
    assert!(
        items[0].get("name").is_none(),
        "no homeserver to read the name from: {v}"
    );
    assert!(
        !v.to_string().contains("bookmark"),
        "nothing about bookmarks: {v}"
    );
    let (st, pg) = call(&app, "GET", &format!("/v1/item/song/{id}"), None).await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert!(
        !pg.to_string().contains("bookmark"),
        "the page itself carries no bookmark count either: {pg}"
    );
    // A card without the count (an older Pinakes): the list is asked for, and counted as listed
    *held_by.lock().unwrap() = serde_json::Value::Null;
    let (_, v) = extras().await;
    assert_eq!(v["collections"]["count"], 2, "never an invented total: {v}");
    // ...and on a Pinakes without the route, no row
    has_route.store(false, std::sync::atomic::Ordering::SeqCst);
    let (_, v) = extras().await;
    assert!(v.get("collections").is_none(), "{v}");
}

#[tokio::test]
async fn item_pages_list_similar_music_from_the_library() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let add = |name: &str, artist: &str, album: &str, genres: &[&str]| {
        let mut t = untagged_track(dir.path().join(format!("{name}.wav")), name, artist);
        t.album = Some(pm_model::Album {
            id: None,
            title: album.into(),
            album_artist: Some(artist.into()),
            release_mbid: None,
            release_group_mbid: None,
            year: None,
            upc: None,
            total_discs: None,
        });
        t.genres = genres.iter().map(|g| g.to_string()).collect();
        s.library.lock().unwrap().upsert_track(&t).unwrap().0
    };
    let seed = add("Seed", "Alpha", "First", &["Disco", "Funk"]);
    add("Both", "Beta", "Second", &["Funk", "Disco"]);
    add("One", "Gamma", "Third", &["Disco"]);
    add("Same Artist", "Alpha", "Other Alpha", &["Jazz"]);
    add("Unrelated", "Delta", "Fourth", &["Jazz"]);
    let app = router(s.clone());
    let titles = |v: &serde_json::Value| -> Vec<String> {
        v["similar"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["title"].as_str().unwrap().to_string())
            .collect()
    };
    // A song: shared genres first (most first), then the same artist's; never itself
    let (st, v) = call(&app, "GET", &format!("/v1/item/song/lib-{seed}/extras"), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(titles(&v), vec!["Both", "One", "Same Artist"], "{v}");
    assert_eq!(v["similar"][0]["kind"], "song");
    assert!(v["similar"][0]["track_id"].is_i64(), "playable: {v}");
    // An album: other albums, then the same artist's other albums
    let album = s
        .library
        .lock()
        .unwrap()
        .get_track(pm_model::TrackId(seed))
        .unwrap()
        .unwrap()
        .album
        .unwrap()
        .id
        .unwrap();
    let (_, v) = call(&app, "GET", &format!("/v1/item/album/lib-{album}/extras"), None).await;
    assert_eq!(titles(&v), vec!["Second", "Third", "Other Alpha"], "{v}");
    // An artist: the artists of the songs that share genres, never the artist itself
    let artist = s
        .library
        .lock()
        .unwrap()
        .get_track(pm_model::TrackId(seed))
        .unwrap()
        .unwrap()
        .artists[0]
        .id
        .unwrap();
    let (_, v) = call(&app, "GET", &format!("/v1/item/artist/lib-{artist}/extras"), None).await;
    // (Alpha has a Jazz song too, so Delta shares a genre; equals come in any order)
    let got = titles(&v);
    assert_eq!(got[0], "Beta", "the most shared first: {v}");
    let mut rest = got[1..].to_vec();
    rest.sort();
    assert_eq!(rest, vec!["Delta", "Gamma"], "{v}");
}

/// Search groups (TASK-pinakes-social-ux A1/A2): own playlists, people and posts from Nexus,
/// `tag:` as `#`, the `tags` parameter, and a library file's format and quality on its row.
#[tokio::test]
async fn search_lists_playlists_people_posts_and_formats() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let key = "k".repeat(52);
    let who = key.clone();
    let mock = Router::new()
        .route("/v1/search", get(|| async { Json(serde_json::json!({"items": []})) }))
        .route(
            "/nexus/v0/stream/users/username",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| {
                let who = who.clone();
                async move {
                    let items = if q.get("username").map(String::as_str) == Some("sat") {
                        serde_json::json!([{"details": {"id": who, "name": "Sat", "bio": "plays bass"}}])
                    } else {
                        serde_json::json!([])
                    };
                    Json(items)
                }
            }),
        )
        .route(
            "/nexus/v0/search/posts/by_content",
            // the best match says nothing about a song, only the words
            get(|| async { Json(serde_json::json!([{"post_key": "author1:0011", "score": 3.0}, {"post_key": "author1:0033", "score": 1.0}, {"post_key": "author1:0055", "score": 0.5}])) }),
        )
        .route(
            "/nexus/v0/search/posts/by_tag/{t}",
            // every tag carries post 0033; `rare` carries only another post
            get(|Path(t): Path<String>| async move {
                let key = if t == "rare" { "author2:0044" } else { "author1:0033" };
                Json(serde_json::json!([{"post_key": key, "score": 1}]))
            }),
        )
        .route(
            "/nexus/v0/stream/posts/by_ids",
            post(|Json(b): Json<serde_json::Value>| async move {
                let all = [
                    ("0011", "short", "Great music tonight, no link".to_string()),
                    ("0033", "short", "Great music tonight\nhttps://open.spotify.com/track/4DVu7YgHVJaeN0C7HNpy2q".to_string()),
                    ("0055", "long", serde_json::json!({"title": "Ten songs for the night", "body": "Start with https://tidal.com/track/183487328/u"}).to_string()),
                ];
                let asked = b["post_ids"].to_string();
                Json(all.iter().filter(|(id, _, _)| asked.contains(id)).map(|(id, kind, content)| serde_json::json!({"details": {"id": id, "author": "author1", "content": content, "uri": format!("pubky://author1/pub/pubky.app/posts/{id}"), "kind": kind, "attachments": null}, "relationships": {"replied": null, "reposted": null, "mentioned": []}})).collect::<Vec<_>>())
            }),
        )
        .route(
            "/nexus/v0/stream/users/by_ids",
            post(|| async { Json(serde_json::json!([{"details": {"id": "author1", "name": "Author One"}}])) }),
        )
        .route(
            "/nexus/v0/search/tags/by_prefix/{p}",
            get(|| async { Json(serde_json::json!([])) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let tid = {
        let lib = s.library.lock().unwrap();
        let tr = untagged_track(dir.path().join("s.flac"), "Saturday Song", "Someone");
        lib.upsert_track(&tr).unwrap().0
    };
    let app = router(s.clone());
    let (st, _) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({"name": "Saturday chill", "track_ids": [tid]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let lines = |app: Router, uri: String| async move {
        let resp = app
            .oneshot(
                axum::http::Request::get(uri)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let sources = resp
            .headers()
            .get("x-pm-sources")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let answers = String::from_utf8_lossy(&body)
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .filter(|v| v.get("source").is_some())
            .collect::<Vec<_>>();
        (sources, answers)
    };
    let (sources, ans) = lines(app.clone(), "/v1/search?q=sat".into()).await;
    assert!(
        sources.contains("people") && sources.contains("posts"),
        "{sources}"
    );
    let lib = ans
        .iter()
        .find(|a| a["source"] == "library")
        .expect("library answered");
    let hits = lib["hits"].as_array().unwrap();
    let pl = hits
        .iter()
        .find(|h| h["kind"] == "playlist")
        .expect("the playlist is a result");
    assert_eq!(pl["title"], "Saturday chill", "{pl}");
    let song = hits
        .iter()
        .find(|h| h["kind"] == "song")
        .expect("the song is a result");
    assert!(song["format"].as_str().is_some_and(|f| !f.is_empty()), "{song}");
    assert!(
        ["hi_res", "lossless", "lossy"].contains(&song["quality"].as_str().unwrap_or("")),
        "{song}"
    );
    let people = ans
        .iter()
        .find(|a| a["source"] == "people")
        .expect("people answered");
    assert_eq!(people["status"], "ok", "{people}");
    assert_eq!(people["hits"][0]["kind"], "person");
    assert_eq!(people["hits"][0]["title"], "Sat");
    assert_eq!(people["hits"][0]["id"], key);
    let posts = ans
        .iter()
        .find(|a| a["source"] == "posts")
        .expect("posts answered");
    assert_eq!(posts["status"], "ok", "{posts}");
    assert_eq!(posts["hits"][0]["kind"], "post");
    assert_eq!(posts["hits"][0]["title"], "Great music tonight");
    assert_eq!(posts["hits"][0]["subtitle"], "Author One");
    assert_eq!(posts["hits"][0]["page"], "https://pubky.app/post/author1/0033");
    // only posts that link to music; an article is named by its title, never its JSON
    assert_eq!(posts["hits"][1]["title"], "Ten songs for the night", "{posts}");
    assert_eq!(posts["hits"].as_array().map(Vec::len), Some(2), "{posts}");
    // `tag:` is `#`: tags only, posts carrying the tag included (a tag no other test searches:
    // answers are cached per process)
    let (sources, _) = lines(app.clone(), "/v1/search?q=tag%3Alofi".into()).await;
    assert_eq!(sources, "library,pubky,posts");
    // several tags: posts carrying all of them
    let (_, ans) = lines(app.clone(), "/v1/search?tags=lofi,deep".into()).await;
    let posts = ans
        .iter()
        .find(|a| a["source"] == "posts")
        .expect("posts answered");
    assert_eq!(
        posts["hits"].as_array().map(Vec::len),
        Some(1),
        "both tags on 0033: {posts}"
    );
    let (_, ans) = lines(app.clone(), "/v1/search?tags=lofi,rare".into()).await;
    let posts = ans
        .iter()
        .find(|a| a["source"] == "posts")
        .expect("posts answered");
    assert_eq!(
        posts["hits"].as_array().map(Vec::len),
        Some(0),
        "no post has both: {posts}"
    );
    let (sources2, ans) = lines(app.clone(), "/v1/search?tags=lofi".into()).await;
    assert_eq!(sources2, sources);
    // the tag reaches the posts search (Nexus's by_tag answers the post)
    let posts = ans
        .iter()
        .find(|a| a["source"] == "posts")
        .expect("posts answered");
    assert_eq!(posts["status"], "ok", "{posts}");
    assert_eq!(posts["hits"][0]["title"], "Great music tonight");
    // One letter is no search for Nexus: people and posts answer with nothing, not an error
    let (_, ans) = lines(app.clone(), "/v1/search?q=a".into()).await;
    for src in ["people", "posts"] {
        let a = ans.iter().find(|a| a["source"] == src).expect("answered");
        assert_eq!(a["status"], "ok", "{a}");
        assert_eq!(a["hits"].as_array().map(Vec::len), Some(0), "{a}");
    }
    assert_eq!(search::hash_tags("rock tag:chill #90s"), vec!["chill", "90s"]);
    assert_eq!(search::text_words("rock tag:chill #90s"), "rock");
    let (sources, _) = lines(app.clone(), "/v1/search?q=sat&in=library".into()).await;
    assert_eq!(sources, "library");
}

/// "Share what I'm listening to" is removed (owner, 2026-10-31: Post about this covers it):
/// its API is gone, and a setting saved before is ignored.
#[tokio::test]
async fn sharing_what_you_listen_to_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    s.library
        .lock()
        .unwrap()
        .set_setting("listening.share", r#"{"share":true}"#)
        .unwrap();
    let app = router(s.clone());
    let (st, _) = call(&app, "GET", "/v1/me/listening", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let on = serde_json::json!({"share": true});
    let (st, _) = call(&app, "PUT", "/v1/me/listening", Some(on)).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

/// Owner report (iPad, 2026-11-04): an album showed every song twice, the NAS file and an old
/// homeserver copy whose file is gone. The album page and its tracks show each song once,
/// play-all gets one per song, and a song kept in two present copies lists them as `versions`.
#[tokio::test]
async fn album_shows_one_row_per_song_with_versions() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let (aid, nas, kept, home) = {
        let lib = s.library.lock().unwrap();
        let album = pm_model::Album {
            id: None,
            title: "Crossroad: Unplugged Live".into(),
            album_artist: Some("Calvin Russell".into()),
            release_mbid: None,
            release_group_mbid: None,
            year: Some(1997),
            upc: None,
            total_discs: None,
        };
        let mut ids = Vec::new();
        for (no, path) in [
            (1, "music/Roon/01.flac"),
            (
                1,
                "homeserver/data/files/u/priv/pubky.music/files/aaaaaaaaaaaaaaaa-01.flac",
            ),
            (2, "music/Roon/02.flac"),
            (
                2,
                "homeserver/data/files/u/priv/pubky.music/files/bbbbbbbbbbbbbbbb-02.flac",
            ),
        ] {
            let mut tr = untagged_track(dir.path().join(path), &format!("Song {no}"), "Calvin Russell");
            tr.album = Some(album.clone());
            tr.track_no = Some(no);
            tr.duration_ms = Some(60_000);
            ids.push(lib.upsert_track(&tr).unwrap().0);
        }
        // The copy of song 1 was deleted; the copy of song 2 is still there
        let gone = dir
            .path()
            .join("homeserver/data/files/u/priv/pubky.music/files/aaaaaaaaaaaaaaaa-01.flac");
        let root = dir.path().join("homeserver/data/files/u/priv/pubky.music/files");
        let scan = lib.begin_scan(&root).unwrap();
        lib.mark_file_seen(&root.join("bbbbbbbbbbbbbbbb-02.flac"), scan)
            .unwrap();
        assert_eq!(lib.mark_missing_under(&root, scan).unwrap(), 1, "{gone:?}");
        let aid = lib
            .get_track(pm_model::TrackId(ids[0]))
            .unwrap()
            .unwrap()
            .album
            .unwrap()
            .id
            .unwrap();
        (aid, ids[0], ids[2], ids[3])
    };
    let (st, al) = call(&app, "GET", &format!("/v1/item/album/lib-{aid}"), None).await;
    assert_eq!(st, StatusCode::OK, "{al}");
    let songs = al["songs"].as_array().unwrap();
    assert_eq!(songs.len(), 2, "{al}");
    assert_eq!(songs[0]["track_id"], nas);
    assert!(
        songs[0].get("versions").is_none(),
        "one present copy: no versions {al}"
    );
    assert_eq!(
        songs[1]["track_id"], kept,
        "the NAS file over the homeserver copy"
    );
    let v = songs[1]["versions"].as_array().unwrap();
    assert_eq!(v.len(), 2, "{al}");
    assert_eq!(
        (v[0]["track_id"].as_i64(), v[0]["best"].as_bool()),
        (Some(kept), Some(true))
    );
    assert_eq!(v[1]["track_id"], home);
    assert_eq!(v[1]["source"], "homeserver");
    assert!(v[1].get("path").is_none(), "no file paths in versions");
    let (st, tr) = call(&app, "GET", &format!("/v1/library/albums/{aid}/tracks"), None).await;
    assert_eq!(st, StatusCode::OK, "{tr}");
    assert_eq!(
        tr["tracks"].as_array().unwrap().len(),
        2,
        "play-all queues one per song"
    );
    assert_eq!(
        tr["versions"][kept.to_string()].as_array().unwrap().len(),
        2,
        "{tr}"
    );
}

/// PR #268 review (Claude H1): a node-only favourite of a song whose file is gone for a while
/// (a NAS share not mounted at a scan) is kept, and is there again when the file is back.
#[tokio::test]
async fn a_favourite_survives_its_file_going_missing() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let nas = dir.path().join("nas");
    let id = {
        let lib = s.library.lock().unwrap();
        lib.upsert_track(&untagged_track(nas.join("01.flac"), "Song", "Someone"))
            .unwrap()
            .0
    };
    let body = serde_json::json!({ "track_id": id });
    let (st, b) = call(&app, "PUT", "/v1/bookmarks", Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{b}");
    assert_eq!(bookmarks::local_ids(&s.library.lock().unwrap()), vec![id]);
    {
        let lib = s.library.lock().unwrap();
        let scan = lib.begin_scan(&nas).unwrap();
        lib.mark_missing_under(&nas, scan).unwrap();
    }
    // Reading the favourites tidies node-only ones: the gone song must stay
    let (st, _) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(bookmarks::local_ids(&s.library.lock().unwrap()), vec![id]);
    {
        let lib = s.library.lock().unwrap();
        let scan = lib.begin_scan(&nas).unwrap();
        lib.mark_file_seen(&nas.join("01.flac"), scan).unwrap();
    }
    let (_, _) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert_eq!(bookmarks::local_ids(&s.library.lock().unwrap()), vec![id]);
}

/// A library album with no MusicBrainz match keeps its Year in About (the release group's
/// "Released" stands in for it only when there is one), and the facts say their kind: the
/// year is a fact, a file's format a reference.
#[tokio::test]
async fn album_without_a_match_keeps_its_year_as_a_fact() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let aid = {
        let lib = s.library.lock().unwrap();
        let album = pm_model::Album {
            id: None,
            title: "Sounds from the Fourth World".into(),
            album_artist: Some("Calvin Russell".into()),
            release_mbid: None,
            release_group_mbid: None,
            year: Some(1991),
            upc: None,
            total_discs: None,
        };
        let mut tr = untagged_track(dir.path().join("music/fw/01.flac"), "Song 1", "Calvin Russell");
        tr.album = Some(album);
        tr.track_no = Some(1);
        let id = lib.upsert_track(&tr).unwrap().0;
        lib.get_track(pm_model::TrackId(id))
            .unwrap()
            .unwrap()
            .album
            .unwrap()
            .id
            .unwrap()
    };
    let (st, al) = call(&app, "GET", &format!("/v1/item/album/lib-{aid}"), None).await;
    assert_eq!(st, StatusCode::OK, "{al}");
    let about = al["about"].as_array().unwrap();
    let year = about.iter().find(|f| f["label"] == "Year");
    assert_eq!(
        year.map(|f| (f["value"].as_str().unwrap(), f["kind"].as_str().unwrap())),
        Some(("1991", "fact")),
        "{al}"
    );
    assert!(
        about.iter().all(|f| f["label"] != "Released"),
        "no release group, no Released: {al}"
    );
    let format = about.iter().find(|f| f["label"] == "Format").unwrap();
    assert_eq!(format["kind"], "ref", "a file's format is a reference: {al}");
}

/// A song put back into the library is found by search at once: restore drops search's kept
/// answer itself. The scan slot is held meanwhile, so restore only queues its folder's scan
/// and no scan's end can drop that answer instead.
#[tokio::test]
async fn a_song_put_back_is_found_by_search_at_once_without_a_scan() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("music")).unwrap();
    write_wav(&dir.path().join("music/one.wav"), 4410);
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let (st, _) = call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(!s.is_scanning());
    let found = |app: Router| async move {
        let (st, a) = call(&app, "GET", "/v1/search?q=one&in=library", None).await;
        assert_eq!(st, StatusCode::OK, "{a}");
        let titles: Vec<String> = a["hits"]
            .as_array()
            .unwrap_or_else(|| panic!("no hits in {a}"))
            .iter()
            .filter(|h| h["kind"] == "song")
            .map(|h| h["title"].as_str().unwrap_or_default().to_string())
            .collect();
        (a["cached"].as_bool().unwrap_or(false), titles)
    };
    let one = vec!["One".to_string()];
    assert_eq!(found(app.clone()).await, (false, one.clone()));
    let (_, t) = call(&app, "GET", "/v1/library/tracks?limit=10", None).await;
    let id = t["tracks"][0]["id"]
        .as_i64()
        .unwrap_or_else(|| panic!("no song in {t}"));
    let (st, _) = call(&app, "DELETE", &format!("/v1/library/tracks/{id}"), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    // Taken out, and asked again: the kept answer without it
    assert_eq!(found(app.clone()).await, (false, Vec::new()));
    assert_eq!(found(app.clone()).await, (true, Vec::new()));
    let (_, h) = call(&app, "GET", "/v1/library/hidden", None).await;
    let path = h[0]["path"]
        .as_str()
        .unwrap_or_else(|| panic!("nothing hidden: {h}"))
        .to_string();
    // No scan can run or end while the slot is held
    let slot = s.scan_slot().expect("no scan running");
    let (st, r) = call(
        &app,
        "POST",
        "/v1/library/hidden/restore",
        Some(serde_json::json!({ "path": path })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        (r["scan_started"].as_bool(), r["scan_queued"].as_bool()),
        (Some(false), Some(true)),
        "{r}"
    );
    // Put back: a fresh library answer that finds it
    assert_eq!(found(app.clone()).await, (false, one));
    drop(slot);
}

/// A person's avatar from Nexus is kept only when it is a picture: anything else answers "no
/// picture", replaces an older one, and is not asked for again for a day.
#[tokio::test]
async fn an_avatar_that_is_no_picture_is_not_kept() {
    const A: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let a2 = asked.clone();
    let mock = Router::new().route(
        "/nexus/static/avatar/{id}",
        get(move || {
            a2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async {
                (
                    [(header::CONTENT_TYPE, "image/svg+xml")],
                    "<svg xmlns='http://www.w3.org/2000/svg'/>",
                )
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    // An older picture kept a day ago
    let kept = s.art_dir.join("people").join(A);
    std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
    std::fs::write(&kept, [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1]).unwrap();
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 24 * 3600);
    std::fs::File::options()
        .write(true)
        .open(&kept)
        .unwrap()
        .set_modified(old)
        .unwrap();
    let app = router(s.clone());
    for _ in 0..2 {
        let r = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/profiles/{A}/avatar"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::NOT_FOUND, "no picture");
    }
    assert_eq!(
        asked.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "asked once in the day"
    );
    assert_eq!(std::fs::read(&kept).unwrap(), b"", "the older picture is gone");
}

#[tokio::test]
async fn owner_tag_suggestions_rename_merge_and_label_delete() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new().route(
        "/nexus/v0/stream/resources/by_ids",
        post(|| async {
            Json(serde_json::json!([{
                "resource": {"id": "r1", "uri": "https://musicbrainz.org/isrc/USCCC1111111"},
                "tags": [
                    {"label": "hypnotic", "taggers": ["a".repeat(52)], "taggers_count": 2, "relationship": false},
                    {"label": "ignored", "taggers": ["b".repeat(52)], "taggers_count": 5, "relationship": true}
                ]
            }]))
        }),
    )
    .route(
        "/nexus/v0/stream/users/by_ids",
        post(|| async {
            Json(serde_json::json!([
                followed_user(&"a".repeat(52), true),
                followed_user(&"b".repeat(52), false)
            ]))
        }),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let (t1, t2, t_pend) = {
        let lib = s.library.lock().unwrap();
        let mut tr1 = untagged_track(dir.path().join("o1.flac"), "One", "A");
        tr1.canonical = Some((
            pm_model::MusicUri::Isrc {
                isrc: pm_model::Isrc::parse("USCCC1111111").unwrap(),
            },
            pm_model::Confidence::TaggedIsrc,
        ));
        tr1.genres = vec!["Techno".into(), "Ambient".into()];
        let mut tr2 = untagged_track(dir.path().join("o2.flac"), "Two", "A");
        tr2.canonical = Some((
            pm_model::MusicUri::Isrc {
                isrc: pm_model::Isrc::parse("USCCC2222222").unwrap(),
            },
            pm_model::Confidence::TaggedIsrc,
        ));
        let tr_p = untagged_track(dir.path().join("op.flac"), "Unmatched", "A");
        (
            lib.upsert_track(&tr1).unwrap().0,
            lib.upsert_track(&tr2).unwrap().0,
            lib.upsert_track(&tr_p).unwrap().0,
        )
    };
    let app = router(s.clone());

    call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": t1, "label": "techno"})),
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": t2, "label": "late-night"})),
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": t_pend, "label": "late-night"})),
    )
    .await;

    // Suggestions on t1: mine has "late-night"; genres excludes already-applied "techno", keeps "ambient".
    let (st, sug) = call(&app, "GET", &format!("/v1/tags/suggestions?track_id={t1}"), None).await;
    assert_eq!(st, StatusCode::OK, "{sug}");
    assert_eq!(sug["mine"][0]["label"], "late-night");
    assert_eq!(sug["genres"][0]["label"], "ambient");
    assert_eq!(sug["genres"].as_array().unwrap().len(), 1);

    // Rename "late-night" -> "afterhours" updates canonical track + pending unmatched track.
    let (st, rep) = call(
        &app,
        "POST",
        "/v1/tags/rename",
        Some(serde_json::json!({"from": "late-night", "to": "afterhours"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rep}");
    assert_eq!(rep["updated"], 2);

    // Merge "afterhours" + "techno" -> "warehouse" across all 3 items.
    let (st, rep) = call(
        &app,
        "POST",
        "/v1/tags/merge",
        Some(serde_json::json!({"sources": ["afterhours", "techno"], "to": "warehouse"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rep}");
    assert_eq!(rep["removed"], 3);

    let (_, listed) = call(&app, "GET", "/v1/tags?include_pending=1", None).await;
    let labels: Vec<&str> = listed["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["label"].as_str().unwrap())
        .collect();
    assert_eq!(labels, vec!["warehouse", "warehouse", "warehouse"]);

    // The sync sends the new tags first: an item is never without both
    let order: Vec<bool> = {
        let lib = s.library.lock().unwrap();
        lib.unsynced_tags().unwrap().iter().map(|t| t.deleted).collect()
    };
    assert!(order.contains(&true) && order.is_sorted(), "{order:?}");

    // A list of songs only tags those, never the whole library.
    let (st, bulk) = call(
        &app,
        "POST",
        "/v1/tags/tracks",
        Some(serde_json::json!({"track_ids": [t1, t_pend], "label": "subset"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{bulk}");
    assert_eq!(bulk["tagged"], 1);
    assert_eq!(
        bulk["waiting_match"], 1,
        "the song not matched yet keeps it until it is: {bulk}"
    );
    let (_, p) = call(&app, "GET", &format!("/v1/tags?track_id={t_pend}"), None).await;
    assert!(
        p["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["label"] == "subset"),
        "{p}"
    );
    let (_, t2_tags) = call(&app, "GET", &format!("/v1/tags?track_id={t2}"), None).await;
    assert!(!t2_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["label"] == "subset"));

    // Label-wide delete removes canonical + pending tags cleanly.
    let (st, _) = call(&app, "DELETE", "/v1/tags?label=warehouse", None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(&app, "DELETE", "/v1/tags?label=subset", None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, after) = call(&app, "GET", "/v1/tags?include_pending=1", None).await;
    assert!(after["tags"].as_array().unwrap().is_empty());

    // Another app's label with its # is the one removed, not its namesake
    {
        let lib = s.library.lock().unwrap();
        for (id, label) in [("h1", "#deep"), ("h2", "deep")] {
            lib.add_tag(id, "https://musicbrainz.org/isrc/USCCC2222222", label, 1)
                .unwrap();
        }
    }
    let (st, r) = call(&app, "DELETE", "/v1/tags?label=%23deep", None).await;
    assert_eq!((st, &r["label"]), (StatusCode::OK, &"#deep".into()), "{r}");
    let (_, after) = call(&app, "GET", "/v1/tags", None).await;
    assert_eq!(after["tags"][0]["label"], "deep", "{after}");
    assert_eq!(after["tags"].as_array().unwrap().len(), 1, "{after}");
}

#[tokio::test]
async fn owner_rename_and_merge_legacy_hash_on_non_collection_leaves_normalized_editable_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let editable_uri = "https://musicbrainz.org/isrc/USCCC3333333";
    let pid = pm_pubky::ids::timestamp_id(1_790_000_000_000_000);
    let stays_post =
        format!("pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/{pid}");
    {
        let lib = s.library.lock().unwrap();
        lib.add_tag("h-stays", &stays_post, "#chill", 1).unwrap();
        lib.add_tag("h-edit", editable_uri, "chill", 1).unwrap();
    }
    let app = router(s.clone());

    let (st_ren, ren) = call(
        &app,
        "POST",
        "/v1/tags/rename",
        Some(serde_json::json!({ "from": "#chill", "to": "ambient" })),
    )
    .await;
    assert_eq!(st_ren, StatusCode::OK, "{ren}");
    assert_eq!(
        ren["updated"], 0,
        "legacy #chill only on non-collection post must not rename editable chill: {ren}"
    );

    let (st_merge, merge) = call(
        &app,
        "POST",
        "/v1/tags/merge",
        Some(serde_json::json!({ "sources": ["#chill"], "to": "ambient" })),
    )
    .await;
    assert_eq!(st_merge, StatusCode::OK, "{merge}");
    assert_eq!(
        merge["updated"], 0,
        "legacy #chill only on non-collection post must not merge editable chill: {merge}"
    );

    let (_, listed) = call(&app, "GET", "/v1/tags", None).await;
    let labels: Vec<(&str, &str)> = listed["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["uri"].as_str().unwrap(), t["label"].as_str().unwrap()))
        .collect();
    assert!(labels.contains(&(editable_uri, "chill")), "{listed}");
    assert!(labels.contains(&(&stays_post, "#chill")), "{listed}");
}

/// With "publish my files' genres" on, a genre tag taken off or renamed is not made again by the
/// next sync; switching the option off and on starts anew.
#[tokio::test]
async fn a_genre_tag_taken_off_is_not_published_again() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let mut ids = Vec::new();
    for i in 0..2 {
        let mut t = untagged_track(dir.path().join(format!("g{i}.flac")), "Song", "A");
        let isrc = pm_model::Isrc::parse(&format!("USGGG000000{i}")).unwrap();
        t.canonical = Some((
            pm_model::MusicUri::Isrc { isrc },
            pm_model::Confidence::TaggedIsrc,
        ));
        t.genres = vec!["Techno".into(), "Ambient".into()];
        ids.push(s.library.lock().unwrap().upsert_track(&t).unwrap().0);
    }
    let app = router(s.clone());
    let labels = || {
        let lib = s.library.lock().unwrap();
        crate::tags::before_sync(&lib);
        let mut l: Vec<String> = lib
            .list_tags(None)
            .unwrap()
            .into_iter()
            .map(|t| t.label)
            .collect();
        l.sort();
        l
    };
    let switch = |on: bool| {
        call(
            &app,
            "PUT",
            "/v1/node/settings",
            Some(serde_json::json!({"genre_tags": on})),
        )
    };
    let (st, r) = switch(true).await;
    assert!(st.is_success(), "{r}");
    assert_eq!(labels(), ["ambient", "ambient", "techno", "techno"]);
    let one = format!("/v1/tags?label=techno&track_id={}", ids[0]);
    call(&app, "DELETE", &one, None).await;
    assert_eq!(labels(), ["ambient", "ambient", "techno"]);
    let to = serde_json::json!({"from": "ambient", "to": "calm"});
    call(&app, "POST", "/v1/tags/rename", Some(to)).await;
    assert_eq!(labels(), ["calm", "calm", "techno"]);
    // Put on one song by hand, or as the new name of another tag: those songs only, not every file
    // with the genre again
    let to = serde_json::json!({"from": "techno", "to": "ambient"});
    call(&app, "POST", "/v1/tags/rename", Some(to)).await;
    assert_eq!(labels(), ["ambient", "calm", "calm"]);
    let one = serde_json::json!({"track_ids": [ids[0]], "label": "techno"});
    call(&app, "POST", "/v1/tags/tracks", Some(one)).await;
    assert_eq!(labels(), ["ambient", "calm", "calm", "techno"]);
    switch(false).await;
    switch(true).await;
    assert_eq!(
        labels(),
        ["ambient", "ambient", "calm", "calm", "techno", "techno"]
    );
}

#[tokio::test]
async fn collection_urls_can_be_tagged_and_shared_following_is_accessible() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let key = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
    let post_uri = format!("pubky://{key}/pub/social/v1/posts/0035WKVKQDHSM");
    let music_uri = format!("pubky://{key}/pub/music/v1/posts/0035WKVKQDHSN");

    // Put & list & suggest & delete on public collection post URIs (social + music)
    for uri in [&post_uri, &music_uri] {
        let (st, put) = call(
            &app,
            "PUT",
            "/v1/tags",
            Some(serde_json::json!({"uri": uri, "label": "late-night"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{put}");
        assert_eq!(put["uri"], uri.as_str());

        let (st, got) = call(
            &app,
            "GET",
            &format!("/v1/tags?uri={}", uri.replace(':', "%3A").replace('/', "%2F")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{got}");
        assert_eq!(got["tags"][0]["label"], "late-night");

        let (st, sug) = call(
            &app,
            "GET",
            &format!(
                "/v1/tags/suggestions?uri={}",
                uri.replace(':', "%3A").replace('/', "%2F")
            ),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{sug}");
        assert_eq!(sug["genres"].as_array().unwrap().len(), 0);

        // Rename ignores unconfirmed notes (`updated == 0`) so tags on bookmarked notes aren't altered globally
        let (st, ren) = call(
            &app,
            "POST",
            "/v1/tags/rename",
            Some(serde_json::json!({"from": "late-night", "to": "dub-sessions"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{ren}");
        assert_eq!(ren["updated"], 0);

        let (st, del) = call(
            &app,
            "DELETE",
            &format!(
                "/v1/tags?uri={}&label=late-night",
                uri.replace(':', "%3A").replace('/', "%2F")
            ),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{del}");
    }

    // Non-post / private URIs remain rejected (400 BAD_REQUEST)
    let priv_uri = format!("pubky://{key}/priv/social/v1/posts/0035WKVKQDHSM");
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": priv_uri, "label": "bad"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Own private collection in ANY public post namespace (/pub/social/v1/ or /pub/music/v1/) is 409 Conflict
    let own_priv_id = pm_pubky::ids::timestamp_id(1_792_540_899_000_000);
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(crate::sync::OWNER_Z32_KEY, key).unwrap();
        let post = pm_pubky::schemas::MusicPost::new(pm_pubky::schemas::MusicContent::Playlist(
            pm_pubky::schemas::Playlist::new("Own Private", None, None, vec![]),
        ));
        lib.upsert_music_post(&pm_library::posts::MusicPostRow {
            id: own_priv_id.clone(),
            kind: pm_pubky::schemas::post::TYPE_PLAYLIST.into(),
            visibility: "private".into(),
            json: serde_json::to_string(&post.post).unwrap(),
            created_at: 1,
            updated_at: 1,
            synced_at: None,
            deleted: false,
        })
        .unwrap();
    }
    for own_uri in [
        format!("pubky://{key}/pub/social/v1/posts/{own_priv_id}"),
        format!("pubky://{key}/pub/music/v1/posts/{own_priv_id}"),
    ] {
        let (st, _) = call(
            &app,
            "PUT",
            "/v1/tags",
            Some(serde_json::json!({"uri": own_uri, "label": "nope"})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{own_uri}");
    }

    // GET /v1/shared/following returns [] cleanly for owner with no post bookmarks, and isolates
    // owner vs listener bookmarks (and leaves unread bookmarks out of Following until confirmed)
    let (st, following) = call(&app, "GET", "/v1/shared/following", None).await;
    assert_eq!(st, StatusCode::OK, "{following}");
    assert_eq!(following, serde_json::json!([]));

    let owner_bm = format!(
        "pubky://{key}/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(1_792_540_801_000_000)
    );
    s.library
        .lock()
        .unwrap()
        .add_bookmark("bm1", &owner_bm, 1)
        .unwrap();
    let (st, owner_fol) = call(&app, "GET", "/v1/shared/following?fresh=1", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        owner_fol,
        serde_json::json!([]),
        "unconfirmed bookmark stays out of Following"
    );

    const LKEY: &str = "rgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({"people": [{"key": LKEY, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
        )
        .unwrap();
    let l_tok = crate::accounts::mint(&s, LKEY).unwrap();
    let l_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/shared/following")
                .header("authorization", format!("Bearer {l_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(l_resp.status(), StatusCode::OK);

    // App and Guest callers lack Capability::Own and cannot read private followed collections
    for role in [crate::accounts::Role::App, crate::accounts::Role::Guest] {
        let caller = crate::accounts::Caller { role, key: None };
        assert!(
            crate::access::decide_path(&s, &caller, &axum::http::Method::GET, "/shared/following").is_some()
        );
    }
}

#[tokio::test]
async fn owner_collection_tag_requires_public_and_make_private_or_delete_removes_tags() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let key = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
    let hs = Arc::new(crate::sync::FakeOwnerHs::new(key));
    s.set_owner_hs(hs.clone());
    s.library
        .lock()
        .unwrap()
        .set_setting(crate::sync::OWNER_Z32_KEY, key)
        .unwrap();
    let app = router(s.clone());

    let (st, created) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({"name": "Private Mix"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    let id = created["summary"]["id"].as_str().unwrap().to_string();
    let post_uri = format!("pubky://{key}/pub/social/v1/posts/{id}");

    // Tagging own private collection is rejected with 409 Conflict
    let (st, err) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": post_uri, "label": "late-night"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{err}");

    // Make public -> writes post to homeserver -> tag succeeds
    let (st, _) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        hs.pub_files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
        "Make public wrote post to homeserver"
    );
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": post_uri, "label": "late-night"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Cross-device tag placed on FakeOwnerHs -> Making private removes both local and remote tags
    let (xtag, xtid) = crate::tags::make_tag_url(&post_uri, "xdev").unwrap();
    let xtag_path = format!("{}{xtid}.json", pm_pubky::v1::tags_dir());
    hs.write_pub(&xtag_path, &serde_json::to_vec(&xtag).unwrap());
    let (st, _) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": false})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!hs.pub_files.lock().unwrap().contains_key(&xtag_path));
    let encoded_uri = post_uri.replace(':', "%3A").replace('/', "%2F");
    let (st, tags_after_priv) = call(&app, "GET", &format!("/v1/tags?uri={encoded_uri}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        tags_after_priv["tags"].as_array().unwrap().is_empty(),
        "{tags_after_priv}"
    );

    // Owner bookmarking a note vs own public collection: Rename / Merge / Delete-by-label skip note (`t 8`)
    call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": true})),
    )
    .await;
    let note_uri = format!(
        "pubky://o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(1_792_540_890_000_000)
    );
    s.library
        .lock()
        .unwrap()
        .add_bookmark(&pm_pubky::schemas::Bookmark::id_of(&note_uri), &note_uri, 1)
        .unwrap();
    call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": post_uri, "label": "late-night"})),
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": note_uri, "label": "late-night"})),
    )
    .await;
    let (st, ren) = call(
        &app,
        "POST",
        "/v1/tags/rename",
        Some(serde_json::json!({"from": "late-night", "to": "dub-hours"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ren}");
    assert_eq!(ren["updated"], 1, "only confirmed collection renamed: {ren}");

    // Merge & label-wide Delete also skip note_uri (`t 8`)
    let (st, merge) = call(
        &app,
        "POST",
        "/v1/tags/merge",
        Some(serde_json::json!({"sources": ["dub-hours"], "to": "late-merged"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{merge}");
    assert_eq!(merge["updated"], 1, "only confirmed collection merged: {merge}");
    call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": post_uri, "label": "late-night"})),
    )
    .await;
    let (st, del_all) = call(&app, "DELETE", "/v1/tags?label=late-night", None).await;
    assert_eq!(st, StatusCode::OK, "{del_all}");
    assert_eq!(del_all["label"], "late-night");
    assert_eq!(del_all["tagged"], false);
    assert_eq!(del_all["removed"], 1);
    assert_eq!(del_all["kept"], 1);

    // Owner PUT /v1/tags returns 409 "couldn't check" when homeserver refuses to list `/posts/{id}/` (`s L1`)
    *hs.fail_list_sub.lock().unwrap() = Some(id.clone());
    let (st, unk_err) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": post_uri, "label": "late-night"})),
    )
    .await;
    *hs.fail_list_sub.lock().unwrap() = None;
    assert_eq!(st, StatusCode::CONFLICT, "{unk_err}");
    assert!(
        unk_err["error"]
            .as_str()
            .unwrap_or_default()
            .contains("homeserver"),
        "{unk_err}"
    );
    let enc_col = post_uri.replace(':', "%3A").replace('/', "%2F");
    let (_, col_tags) = call(&app, "GET", &format!("/v1/tags?uri={enc_col}"), None).await;
    assert!(
        !col_tags["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["label"] == "late-night"),
        "confirmed collection tag deleted by label: {col_tags}"
    );

    let (_, note_tags) = call(
        &app,
        "GET",
        &format!(
            "/v1/tags?uri={}",
            note_uri.replace(':', "%3A").replace('/', "%2F")
        ),
        None,
    )
    .await;
    assert_eq!(note_tags["tags"][0]["label"], "late-night");

    // Delete public collection (with remote unshare / cross-device tag) -> cleans tags & rejects future 409
    hs.write_pub(&xtag_path, &serde_json::to_vec(&xtag).unwrap());
    let (st, _) = call(&app, "DELETE", &format!("/v1/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert!(!hs.pub_files.lock().unwrap().contains_key(&xtag_path));
    let (st, tags_after_del) = call(&app, "GET", &format!("/v1/tags?uri={encoded_uri}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        tags_after_del["tags"].as_array().unwrap().is_empty(),
        "{tags_after_del}"
    );
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": post_uri, "label": "late-night"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
}

#[tokio::test]
async fn home_people_rows_and_discover_explore_work_for_owner_and_listener() {
    let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
    const BEN: &str = "dgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    const LISTENER: &str = "rgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    const SONG_URI: &str = "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69";

    let ben_zed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ben_zed_c = ben_zed.clone();
    let owner_fol_ben = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let owner_fol_ben_c = owner_fol_ben.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new()
        .route(
            "/v1/search",
            get(
                |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                    if q.get("facet").map(String::as_str) == Some("tags") {
                        return Json(serde_json::json!({
                            "items": [],
                            "facets": {"tags": [{"label": "dub", "count": 5}]}
                        }));
                    }
                    if q.get("tags").map(String::as_str) == Some("dub") {
                        return Json(serde_json::json!({
                            "items": [{
                                "id": "c1",
                                "uri": SONG_URI,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "King Tubby",
                                "artist": "Augustus Pablo"
                            }]
                        }));
                    }
                    if q.get("tags").map(String::as_str) == Some("ambient") {
                        return Json(serde_json::json!({
                            "items": [{
                                "id": "c2",
                                "uri": "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Ambient Tide",
                                "artist": "Brian Eno"
                            }]
                        }));
                    }
                    Json(serde_json::json!({"items": []}))
                },
            ),
        )
        .route("/nexus/v0/stream/posts", get(|| async { Json(serde_json::json!([])) }))
        .route(
            "/nexus/v0/resource/by-uri",
            get(|Query(q): Query<std::collections::HashMap<String, String>>| async move {
                let tagger = if q.get("uri").is_some_and(|u| u.contains("22222222")) {
                    "pgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"
                } else {
                    BEN
                };
                let label = if tagger == BEN { "dub" } else { "ambient" };
                Json(serde_json::json!({
                    "resource": {"id": "r1", "uri": SONG_URI},
                    "tags": [{"label": label, "taggers": [tagger], "taggers_count": 1}]
                }))
            }),
        )
        .route(
            "/nexus/v0/user/{id}",
            get(|axum::extract::Path(id): axum::extract::Path<String>| async move {
                Json(serde_json::json!({
                    "details": {"id": id, "name": "Viewer", "links": []},
                    "counts": {"followers": 0, "following": 1}
                }))
            }),
        )
        .route(
            "/nexus/v0/stream/users/by_ids",
            post({
                let bz = ben_zed_c.clone();
                let ofb = owner_fol_ben_c.clone();
                move |Json(b): Json<serde_json::Value>| {
                    let bz = bz.clone();
                    let ofb = ofb.clone();
                    async move {
                        let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                        let viewer = b.get("viewer_id").and_then(|v| v.as_str());
                        let rel = matches!(viewer, Some(v) if v == LISTENER || v == "xgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo")
                            || (ofb.load(std::sync::atomic::Ordering::SeqCst)
                                && viewer == Some("ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"));
                        let list: Vec<_> = ids
                            .into_iter()
                            .filter_map(|i| {
                                if i == BEN {
                                    let bname = if bz.load(std::sync::atomic::Ordering::SeqCst) {
                                        "Zed"
                                    } else {
                                        "Ben"
                                    };
                                    Some(serde_json::json!({
                                        "details": {"id": BEN, "name": bname, "links": []},
                                        "relationship": {"following": rel, "followed_by": false}
                                    }))
                                } else if i == "pgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo" {
                                    Some(serde_json::json!({"details": {"id": i, "name": "Tom", "links": []}}))
                                } else {
                                    None
                                }
                            })
                            .collect();
                        Json(list)
                    }
                }
            }),
        )
        .layer(axum::middleware::from_fn(pinakes_search_parameters));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("owner-tok"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let get_auth = |uri: &'static str, tok: &str| {
        let app = app.clone();
        let hdr = format!("Bearer {tok}");
        async move {
            let resp = app
                .oneshot(
                    Request::builder()
                        .method("GET")
                        .uri(uri)
                        .header("authorization", hdr)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let st = resp.status();
            let bytes = http_body_util::BodyExt::collect(resp.into_body())
                .await
                .unwrap()
                .to_bytes();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
            (st, v)
        }
    };

    // Without real tags or identity (only D3 empty state), similar-people asks to sign in / tag
    let (st, sim_empty) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{sim_empty}");
    assert_eq!(sim_empty["needs"], "pubky");

    // Even with unsynced or published local tags, unsigned-in owner gets needs=pubky so they never recommend themselves
    s.library
        .lock()
        .unwrap()
        .add_tag("0035WKVKQDHSM", SONG_URI, "dub", 1)
        .unwrap();
    let (st, sim_signed_out) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{sim_signed_out}");
    assert_eq!(sim_signed_out["needs"], "pubky", "{sim_signed_out}");

    // Unsynced tag does not find Ben once signed in; once marked synced, owner finds Ben and cache clears via set_sync
    const OWNER: &str = "ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    s.set_test_owner(Some(OWNER));
    let (st, sim_unsynced) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{sim_unsynced}");
    assert!(
        sim_unsynced["people"].as_array().is_none_or(|a| a.is_empty()),
        "unsynced tag must not leak to taste query: {sim_unsynced}"
    );

    s.library
        .lock()
        .unwrap()
        .mark_tag_synced("0035WKVKQDHSM", 10)
        .unwrap();
    crate::home::invalidate_caller(&s, None, &["similar-people", "yours"]);
    let (st, sim) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{sim}");
    assert_eq!(sim["people"][0]["name"], "Ben", "{sim}");
    assert_eq!(sim["people"][0]["reason"], "Tagged #dub too");

    // Deleting the owner's tag invalidates their similar-people cache immediately (Rule 5 / f M3)
    let del_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri("/v1/tags?label=dub")
                .header("authorization", "Bearer owner-tok")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    let (st, sim_after_del) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        sim_after_del["people"].as_array().is_none_or(|a| a.is_empty()),
        "tag delete must invalidate home cache: {sim_after_del}"
    );
    s.library
        .lock()
        .unwrap()
        .add_tag("0035WKVKQDHSM", SONG_URI, "dub", 1)
        .unwrap();
    s.library
        .lock()
        .unwrap()
        .mark_tag_synced("0035WKVKQDHSM", 10)
        .unwrap();
    crate::home::invalidate_caller(&s, None, &["similar-people", "yours"]);

    let (st, cols) = get_auth("/v1/home/new-collections", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{cols}");
    assert!(cols["collections"].as_array().is_none_or(|a| a.is_empty()));
    assert!(cols["note"].as_str().unwrap().contains("Share a collection"));

    // Owner sees all four Discover sections at /v1/discover/explore and /v1/discover/explore/{section}
    let (st, exp_owner) = get_auth("/v1/discover/explore", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{exp_owner}");
    assert_eq!(exp_owner["tags"]["tags"][0][0], "dub");
    assert_eq!(exp_owner["people"]["people"][0]["name"], "Ben");
    let (st, exp_tags) = get_auth("/v1/discover/explore/tags", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{exp_tags}");
    assert_eq!(exp_tags["tags"][0][0], "dub");
    let (st, exp_bad) = get_auth("/v1/discover/explore/nope", "owner-tok").await;
    assert_eq!(st, StatusCode::NOT_FOUND, "{exp_bad}");

    // Owner's private bookmark is a collection by BEN (whom BOTH listeners follow in Nexus!)
    // so if owner's bookmarks ever leaked into listener's row, "Secret Mix" would appear and fail (`t 6`).
    let owner_secret_col = format!(
        "pubky://{BEN}/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(1_792_540_850_000_000)
    );
    s.library
        .lock()
        .unwrap()
        .add_bookmark("bm-owner-secret", &owner_secret_col, 1)
        .unwrap();

    // Listener sees public tags & collections, never owner's taste profile/tags/bookmarks
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({"people": [
                {"key": LISTENER, "access": "music", "music_enabled": true, "added_at": 1}
            ]})
            .to_string(),
        )
        .unwrap();
    let l_tok = crate::accounts::mint(&s, LISTENER).unwrap();
    let (st, exp_listener) = get_auth("/v1/discover/explore", &l_tok).await;
    assert_eq!(st, StatusCode::OK, "{exp_listener}");
    assert_eq!(exp_listener["tags"]["tags"][0][0], "dub");
    assert!(exp_listener["people"]["people"]
        .as_array()
        .is_none_or(|a| a.is_empty()));
    let (st, exp_l_fol) = get_auth("/v1/discover/explore/following", &l_tok).await;
    assert_eq!(st, StatusCode::OK, "{exp_l_fol}");
    assert!(exp_l_fol["collections"].as_array().is_none_or(|a| a.is_empty()));
    let (st, exp_l_people) = get_auth("/v1/discover/explore/similar-people", &l_tok).await;
    assert_eq!(st, StatusCode::OK, "{exp_l_people}");
    assert!(exp_l_people["people"].as_array().is_none_or(|a| a.is_empty()));

    // Ask as OWNER right before the swap, swap through set_sync to OWNER_TWO, ask as B, then swap back
    // to OWNER with a changed Nexus answer so missing clears or missing owner key in cache fails (`t 1`).
    let (st, pre_a) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{pre_a}");
    assert_eq!(pre_a["people"][0]["name"], "Ben", "{pre_a}");
    assert!(
        !pre_a["people"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["name"] == "Tom"),
        "{pre_a}"
    );

    // 1) Owner key in Home cache key (`caller_key_tag`): swap ONLY with `set_test_owner`, no `set_sync`.
    // 2) `set_sync` clears Home cache & profile_cache without any manual clear (`t 1`).
    const OWNER_TWO: &str = "zgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    const SONG_TWO: &str = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
    s.library
        .lock()
        .unwrap()
        .add_tag("0035WKVKQDHSN", SONG_TWO, "ambient", 2)
        .unwrap();
    s.library
        .lock()
        .unwrap()
        .mark_tag_synced("0035WKVKQDHSN", 11)
        .unwrap();
    s.set_test_owner(Some(OWNER_TWO));
    let (st, exp_two_no_sync) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{exp_two_no_sync}");
    assert!(
        exp_two_no_sync["people"]
            .as_array()
            .is_some_and(|a| a.iter().any(|p| p["name"] == "Tom")),
        "owner key in cache key isolates OWNER_TWO without set_sync: {exp_two_no_sync}"
    );
    s.set_test_owner(Some(OWNER));
    let (st, cached_a) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{cached_a}");
    assert_eq!(cached_a["people"][0]["name"], "Ben", "{cached_a}");

    // Now swap back via set_sync(None) while Nexus answers "Zed", with NO manual profile_cache clear:
    // proves set_sync clears BOTH Home cache and profile_cache.
    ben_zed.store(true, std::sync::atomic::Ordering::SeqCst);
    s.set_test_owner(Some(OWNER));
    s.set_sync(None);
    let (st, post_a) = get_auth("/v1/home/similar-people", "owner-tok").await;
    assert_eq!(st, StatusCode::OK, "{post_a}");
    assert!(
        post_a["people"]
            .as_array()
            .is_some_and(|a| a.iter().any(|p| p["name"] == "Zed")),
        "swapping via set_sync sees changed Nexus answer without manual cache clear: {post_a}"
    );
    ben_zed.store(false, std::sync::atomic::Ordering::SeqCst);

    // Owner bookmark + listener isolation across two listeners via HTTP /v1/bookmarks and /v1/home/following (t 5, t 7)
    const LISTENER_TWO: &str = "xgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({"people": [
                {"key": LISTENER, "access": "music", "music_enabled": true, "added_at": 1},
                {"key": LISTENER_TWO, "access": "music", "music_enabled": true, "added_at": 2}
            ]})
            .to_string(),
        )
        .unwrap();
    let l1_col = format!(
        "pubky://{BEN}/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(1_792_540_860_000_000)
    );
    let l2_col = format!(
        "pubky://{BEN}/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(1_792_540_870_000_000)
    );
    struct TwoListenersHs {
        l1: String,
        l1_col: String,
        l2: String,
        l2_col: String,
    }
    #[async_trait::async_trait]
    impl crate::personal::PersonalHomeserver for TwoListenersHs {
        fn connected(&self, key: &str) -> bool {
            key == self.l1 || key == self.l2
        }
        async fn disconnect(&self, _key: &str) -> Result<(), String> {
            Ok(())
        }
        async fn bookmarks(
            &self,
            key: &str,
            _known: &[(String, i64)],
        ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
            if key == self.l1 {
                Ok(vec![(self.l1_col.clone(), 1)])
            } else if key == self.l2 {
                Ok(vec![(self.l2_col.clone(), 1)])
            } else {
                Ok(Vec::new())
            }
        }
        async fn put_bookmark(
            &self,
            _k: &str,
            _u: &str,
            _a: i64,
        ) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn delete_bookmark(&self, _k: &str, _u: &str) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn list(
            &self,
            _k: &str,
            _d: &str,
            _e: bool,
        ) -> Result<Vec<String>, crate::personal::PersonalError> {
            Ok(Vec::new())
        }
        async fn read(&self, _k: &str, _p: &str) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
            Ok(None)
        }
        async fn write(
            &self,
            _k: &str,
            _p: &str,
            _b: &serde_json::Value,
        ) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn remove(&self, _k: &str, _p: &str) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
    }
    s.set_personal_homeserver(Arc::new(TwoListenersHs {
        l1: LISTENER.into(),
        l1_col: l1_col.clone(),
        l2: LISTENER_TWO.into(),
        l2_col: l2_col.clone(),
    }));
    crate::home::invalidate_all();
    // Follow Ben in owner settings & fill owner following cache before testing mutation invalidation (t 5)
    let bm_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri("/v1/bookmarks")
                .header("authorization", "Bearer owner-tok")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({"uri": owner_secret_col}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(bm_resp.status().is_success(), "{:?}", bm_resp.status());
    let l1_tok = crate::accounts::mint(&s, LISTENER).unwrap();
    let l2_tok = crate::accounts::mint(&s, LISTENER_TWO).unwrap();
    let (l1_id, l2_id) = (l1_col.clone(), l2_col.clone());
    let reader = Arc::new(
        move |_k: &str, id: &str| -> Result<pm_pubky::schemas::Playlist, ApiError> {
            let name = if id == l1_id.rsplit('/').next().unwrap_or("") {
                "L1 Mix"
            } else if id == l2_id.rsplit('/').next().unwrap_or("") {
                "L2 Mix"
            } else {
                "Secret Mix"
            };
            let mut p = pm_pubky::schemas::Playlist::new(name, None, None, Vec::new());
            p.updated_at = 100;
            Ok(p)
        },
    );
    let l1_exp = crate::shared::MOCK_READ_ONE
        .scope(
            reader.clone(),
            get_auth("/v1/discover/explore/following", &l1_tok),
        )
        .await;
    assert_eq!(l1_exp.0, StatusCode::OK, "{}", l1_exp.1);
    assert!(
        l1_exp.1["collections"]
            .as_array()
            .is_some_and(|a| a.iter().any(|c| c["name"] == "L1 Mix")),
        "listener 1 sees own followed bookmarked collection: {}",
        l1_exp.1
    );
    assert!(l1_exp.1["collections"].as_array().is_none_or(|a| a
        .iter()
        .all(|c| c["name"] != "Secret Mix" && c["name"] != "L2 Mix")));
    let l2_exp = crate::shared::MOCK_READ_ONE
        .scope(
            reader.clone(),
            get_auth("/v1/discover/explore/following", &l2_tok),
        )
        .await;
    assert_eq!(l2_exp.0, StatusCode::OK, "{}", l2_exp.1);
    assert!(
        l2_exp.1["collections"]
            .as_array()
            .is_some_and(|a| a.iter().any(|c| c["name"] == "L2 Mix")),
        "listener 2 sees own followed bookmarked collection: {}",
        l2_exp.1
    );
    assert!(l2_exp.1["collections"].as_array().is_none_or(|a| a
        .iter()
        .all(|c| c["name"] != "Secret Mix" && c["name"] != "L1 Mix")));

    // Table test (`t 2`): bookmark put/delete, tag put/delete/bulk/rename/merge (owner & listener), and sync
    // each clear ONLY the caller's cached Home rows while keeping another listener's cached row intact.
    {
        struct RouteMutHs {
            files: std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>,
            bms: std::sync::Mutex<std::collections::HashMap<String, Vec<(String, i64)>>>,
        }
        #[async_trait::async_trait]
        impl crate::personal::PersonalHomeserver for RouteMutHs {
            fn connected(&self, _key: &str) -> bool {
                true
            }
            async fn disconnect(&self, _key: &str) -> Result<(), String> {
                Ok(())
            }
            async fn bookmarks(
                &self,
                key: &str,
                _known: &[(String, i64)],
            ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
                Ok(self.bms.lock().unwrap().get(key).cloned().unwrap_or_default())
            }
            async fn put_bookmark(
                &self,
                key: &str,
                uri: &str,
                at: i64,
            ) -> Result<(), crate::personal::PersonalError> {
                let mut g = self.bms.lock().unwrap();
                let list = g.entry(key.to_string()).or_default();
                list.retain(|(u, _)| u != uri);
                list.push((uri.to_string(), at));
                Ok(())
            }
            async fn delete_bookmark(
                &self,
                key: &str,
                uri: &str,
            ) -> Result<(), crate::personal::PersonalError> {
                let mut g = self.bms.lock().unwrap();
                if let Some(list) = g.get_mut(key) {
                    list.retain(|(u, _)| u != uri);
                }
                Ok(())
            }
            async fn list(
                &self,
                key: &str,
                dir: &str,
                _expected: bool,
            ) -> Result<Vec<String>, crate::personal::PersonalError> {
                let prefix = format!("{key}:{dir}");
                Ok(self
                    .files
                    .lock()
                    .unwrap()
                    .keys()
                    .filter(|k| k.starts_with(&prefix))
                    .map(|k| k[key.len() + 1..].to_string())
                    .collect())
            }
            async fn read(
                &self,
                key: &str,
                path: &str,
            ) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
                Ok(self.files.lock().unwrap().get(&format!("{key}:{path}")).cloned())
            }
            async fn write(
                &self,
                key: &str,
                path: &str,
                body: &serde_json::Value,
            ) -> Result<(), crate::personal::PersonalError> {
                self.files
                    .lock()
                    .unwrap()
                    .insert(format!("{key}:{path}"), serde_json::to_vec(body).unwrap());
                Ok(())
            }
            async fn remove(&self, key: &str, path: &str) -> Result<(), crate::personal::PersonalError> {
                self.files.lock().unwrap().remove(&format!("{key}:{path}"));
                Ok(())
            }
        }

        let rm_hs = Arc::new(RouteMutHs {
            files: Default::default(),
            bms: Default::default(),
        });
        let ben_new_bm = format!(
            "pubky://{BEN}/pub/social/v1/posts/{}",
            pm_pubky::ids::timestamp_id(1_792_540_880_000_000)
        );
        rm_hs
            .bms
            .lock()
            .unwrap()
            .insert(LISTENER.into(), vec![(l1_col.clone(), 1)]);
        rm_hs
            .bms
            .lock()
            .unwrap()
            .insert(LISTENER_TWO.into(), vec![(l2_col.clone(), 1)]);
        s.set_personal_homeserver(rm_hs.clone());
        s.set_test_owner(Some(OWNER));
        let owner_hs = Arc::new(crate::sync::FakeOwnerHs::new(OWNER));
        s.set_owner_hs(owner_hs.clone());
        owner_fol_ben.store(true, std::sync::atomic::Ordering::SeqCst);
        s.profile_cache.lock().unwrap().clear();
        crate::home::invalidate_all();

        let call_tok = |m: &'static str, uri: String, tok: &str, body: Option<serde_json::Value>| {
            let app = app.clone();
            let tok = tok.to_string();
            async move {
                let mut req = Request::builder()
                    .method(m)
                    .uri(&uri)
                    .header("authorization", format!("Bearer {tok}"));
                let body = match body {
                    Some(v) => {
                        req = req.header("content-type", "application/json");
                        Body::from(v.to_string())
                    }
                    None => Body::empty(),
                };
                let resp = app.oneshot(req.body(body).unwrap()).await.unwrap();
                let st = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
                (st, v)
            }
        };

        // Prime LISTENER_TWO cache so every owner/listener1 mutation must leave LISTENER_TWO intact
        let l2_prime = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), &l2_tok, None),
            )
            .await;
        assert!(l2_prime.1["collections"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["name"] == "L2 Mix"));

        // Owner bookmarks: PUT then DELETE
        let o_b0 = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), "owner-tok", None),
            )
            .await;
        let n0 = o_b0.1["collections"].as_array().map(|a| a.len()).unwrap_or(0);
        assert_eq!(
            call_tok(
                "PUT",
                "/v1/bookmarks".into(),
                "owner-tok",
                Some(serde_json::json!({"uri": ben_new_bm}))
            )
            .await
            .0,
            StatusCode::OK
        );
        let o_b1 = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), "owner-tok", None),
            )
            .await;
        assert!(
            o_b1.1["collections"].as_array().unwrap().len() > n0,
            "owner bookmark PUT invalidates following"
        );
        let enc_bm = ben_new_bm.replace(':', "%3A").replace('/', "%2F");
        assert_eq!(
            call_tok("DELETE", format!("/v1/bookmarks?uri={enc_bm}"), "owner-tok", None)
                .await
                .0,
            StatusCode::OK
        );
        let o_b2 = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), "owner-tok", None),
            )
            .await;
        assert_eq!(
            o_b2.1["collections"].as_array().map(|a| a.len()).unwrap_or(0),
            n0,
            "owner bookmark DELETE invalidates following"
        );

        // Listener 1 bookmarks: PUT & DELETE
        rm_hs.bms.lock().unwrap().insert(LISTENER_TWO.into(), Vec::new()); // if L2 cache dropped, it would lose "L2 Mix"!
        let l1_b0 = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), &l1_tok, None),
            )
            .await;
        assert_eq!(l1_b0.1["collections"].as_array().unwrap().len(), 1);
        assert_eq!(
            call_tok(
                "PUT",
                "/v1/bookmarks".into(),
                &l1_tok,
                Some(serde_json::json!({"uri": ben_new_bm}))
            )
            .await
            .0,
            StatusCode::OK
        );
        let l1_b1 = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), &l1_tok, None),
            )
            .await;
        assert_eq!(
            l1_b1.1["collections"].as_array().unwrap().len(),
            2,
            "listener bookmark PUT invalidates caller"
        );
        assert_eq!(
            call_tok("DELETE", format!("/v1/bookmarks?uri={enc_bm}"), &l1_tok, None)
                .await
                .0,
            StatusCode::OK
        );
        let l1_b2 = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), &l1_tok, None),
            )
            .await;
        assert_eq!(
            l1_b2.1["collections"].as_array().unwrap().len(),
            1,
            "listener bookmark DELETE invalidates caller"
        );

        // L2 still kept its cached "L2 Mix" even though rm_hs.bms now returns [] for LISTENER_TWO!
        let l2_kept = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                call_tok("GET", "/v1/discover/explore/following".into(), &l2_tok, None),
            )
            .await;
        assert!(
            l2_kept.1["collections"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["name"] == "L2 Mix"),
            "LISTENER_TWO cache stayed intact across owner & L1 mutations: {}",
            l2_kept.1
        );

        // Owner tag put / rename / merge / delete & sync
        crate::home::invalidate_all();
        assert_eq!(
            call_tok("DELETE", "/v1/tags?label=ambient".into(), "owner-tok", None)
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            call_tok("DELETE", "/v1/tags?label=dub".into(), "owner-tok", None)
                .await
                .0,
            StatusCode::OK
        );
        assert!(
            call_tok("GET", "/v1/home/similar-people".into(), "owner-tok", None)
                .await
                .1["people"]
                .as_array()
                .is_none_or(|a| a.is_empty())
        );
        assert_eq!(
            call_tok(
                "PUT",
                "/v1/tags".into(),
                "owner-tok",
                Some(serde_json::json!({"uri": SONG_URI, "label": "dub"}))
            )
            .await
            .0,
            StatusCode::OK
        );
        let tags_to_sync = s.library.lock().unwrap().list_tags(Some(SONG_URI)).unwrap();
        {
            let lib = s.library.lock().unwrap();
            for t in tags_to_sync.iter().filter(|t| t.label == "dub") {
                lib.mark_tag_synced(&t.id, 10).unwrap();
            }
        }
        assert_eq!(
            call_tok("GET", "/v1/home/similar-people".into(), "owner-tok", None)
                .await
                .1["people"][0]["name"],
            "Ben"
        );
        assert_eq!(
            call_tok(
                "POST",
                "/v1/tags/rename".into(),
                "owner-tok",
                Some(serde_json::json!({"from": "dub", "to": "other"}))
            )
            .await
            .0,
            StatusCode::OK
        );
        assert!(
            call_tok("GET", "/v1/home/similar-people".into(), "owner-tok", None)
                .await
                .1["people"]
                .as_array()
                .is_none_or(|a| a.is_empty()),
            "owner rename invalidates cache"
        );
        // Prime with synced "dub" -> merge INTO "other" -> cache drops immediately without manual invalidation!
        let mut rep_merge = crate::SyncReport::default();
        crate::sync::sync_posts_and_tags(
            owner_hs.as_ref(),
            &s.library,
            true,
            false,
            false,
            None,
            None,
            &mut rep_merge,
        )
        .await
        .unwrap();
        // Now "other" was synced from rename; add synced "dub" back via PUT + sync, prime cache, then merge "dub" -> "other"
        assert_eq!(
            call_tok(
                "PUT",
                "/v1/tags".into(),
                "owner-tok",
                Some(serde_json::json!({"uri": SONG_URI, "label": "dub"}))
            )
            .await
            .0,
            StatusCode::OK
        );
        crate::sync::sync_posts_and_tags(
            owner_hs.as_ref(),
            &s.library,
            true,
            false,
            false,
            None,
            None,
            &mut rep_merge,
        )
        .await
        .unwrap();
        crate::home::invalidate_owner_sections(OWNER, &["following", "similar-people", "yours"]);
        let before_merge = call_tok("GET", "/v1/home/similar-people".into(), "owner-tok", None)
            .await
            .1;
        assert_eq!(before_merge["people"][0]["name"], "Ben");
        assert_eq!(before_merge["people"][0]["reason"], "Tagged #dub too");
        assert_eq!(
            call_tok(
                "POST",
                "/v1/tags/merge".into(),
                "owner-tok",
                Some(serde_json::json!({"sources": ["dub"], "to": "other"}))
            )
            .await
            .0,
            StatusCode::OK
        );
        let after_merge = call_tok("GET", "/v1/home/similar-people".into(), "owner-tok", None)
            .await
            .1;
        assert_ne!(
            after_merge["people"][0]["reason"], "Tagged #dub too",
            "owner merge invalidates cache immediately without waiting for sync: {after_merge}"
        );

        // Owner POST /v1/tags/bulk invalidates owner's cached Home rows (`tags.rs:599`, `t 11`)
        let bulk_tid = {
            let lib = s.library.lock().unwrap();
            let mut tr = crate::tests::untagged_track(dir.path().join("bulk.flac"), "Bulk Dub", "Art");
            tr.canonical = Some((
                pm_model::MusicUri::parse(SONG_URI).unwrap(),
                pm_model::Confidence::ConfirmedByUser,
            ));
            lib.upsert_track(&tr).unwrap().0
        };
        assert_eq!(
            call_tok("DELETE", "/v1/tags?label=other".into(), "owner-tok", None)
                .await
                .0,
            StatusCode::OK
        );
        assert!(
            call_tok("GET", "/v1/home/similar-people".into(), "owner-tok", None)
                .await
                .1["people"]
                .as_array()
                .is_none_or(|a| a.is_empty()),
            "prime empty owner similar-people before bulk tag"
        );
        assert_eq!(
            call_tok(
                "POST",
                "/v1/tags/tracks".into(),
                "owner-tok",
                Some(serde_json::json!({"label": "dub", "track_ids": [bulk_tid]}))
            )
            .await
            .0,
            StatusCode::OK
        );
        {
            let lib = s.library.lock().unwrap();
            for t in lib.list_tags(Some(SONG_URI)).unwrap() {
                if t.label == "dub" {
                    lib.mark_tag_synced(&t.id, 12).unwrap();
                }
            }
        }
        assert_eq!(
            call_tok("GET", "/v1/home/similar-people".into(), "owner-tok", None)
                .await
                .1["people"][0]["name"],
            "Ben",
            "owner bulk tagging invalidated cached empty similar-people row"
        );

        // Note: real `PubkySync::sync` cache invalidation is verified in `testnet_sync.rs`.

        // Listener tag PUT, bulk, rename, merge, delete all clear listener's similar-people cache
        let enc_song = SONG_URI.replace(':', "%3A").replace('/', "%2F");
        assert!(
            call_tok("GET", "/v1/discover/explore/similar-people".into(), &l1_tok, None)
                .await
                .1["people"]
                .as_array()
                .is_none_or(|a| a.is_empty()),
            "prime empty listener similar-people before listener bulk tag"
        );
        assert_eq!(
            call_tok(
                "POST",
                "/v1/tags/tracks".into(),
                &l1_tok,
                Some(serde_json::json!({"label": "dub", "track_ids": [bulk_tid]}))
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            call_tok("GET", "/v1/discover/explore/similar-people".into(), &l1_tok, None)
                .await
                .1["people"][0]["name"],
            "Ben",
            "listener bulk tagging invalidated cached similar-people row"
        );
        assert_eq!(
            call_tok(
                "DELETE",
                format!("/v1/tags?uri={enc_song}&label=dub"),
                &l1_tok,
                None
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            call_tok(
                "PUT",
                "/v1/tags".into(),
                &l1_tok,
                Some(serde_json::json!({"uri": SONG_URI, "label": "dub"}))
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            call_tok("GET", "/v1/discover/explore/similar-people".into(), &l1_tok, None)
                .await
                .1["people"][0]["name"],
            "Ben"
        );
        let l1_before_ren = call_tok("GET", "/v1/discover/explore/similar-people".into(), &l1_tok, None)
            .await
            .1;
        assert_eq!(l1_before_ren["people"][0]["reason"], "Tagged #dub too");
        assert_eq!(
            call_tok(
                "POST",
                "/v1/tags/rename".into(),
                &l1_tok,
                Some(serde_json::json!({"from": "dub", "to": "renamedl1"}))
            )
            .await
            .0,
            StatusCode::OK
        );
        let l1_after_ren = call_tok("GET", "/v1/discover/explore/similar-people".into(), &l1_tok, None)
            .await
            .1;
        assert_ne!(
            l1_after_ren["people"][0]["reason"], "Tagged #dub too",
            "listener rename invalidates cache: {l1_after_ren}"
        );
        assert_eq!(
            call_tok(
                "POST",
                "/v1/tags/merge".into(),
                &l1_tok,
                Some(serde_json::json!({"sources": ["renamedl1"], "to": "dub"}))
            )
            .await
            .0,
            StatusCode::OK
        );
        let l1_after_merge = call_tok("GET", "/v1/discover/explore/similar-people".into(), &l1_tok, None)
            .await
            .1;
        assert_eq!(
            l1_after_merge["people"][0]["reason"], "Tagged #dub too",
            "listener merge invalidates cache: {l1_after_merge}"
        );
        assert_eq!(
            call_tok(
                "DELETE",
                format!("/v1/tags?uri={enc_song}&label=dub"),
                &l1_tok,
                None
            )
            .await
            .0,
            StatusCode::OK
        );
        assert!(
            call_tok("GET", "/v1/discover/explore/similar-people".into(), &l1_tok, None)
                .await
                .1["people"]
                .as_array()
                .is_none_or(|a| a.is_empty()),
            "listener single tag delete invalidates cache"
        );
    }

    // Party guest and app passwords cannot open /v1/discover/explore or /v1/discover/explore/{section}
    let guest = crate::accounts::Caller {
        role: crate::accounts::Role::Guest,
        key: None,
    };
    assert!(crate::access::decide_path(&s, &guest, &axum::http::Method::GET, "/discover/explore").is_some());
    assert!(
        crate::access::decide_path(&s, &guest, &axum::http::Method::GET, "/discover/explore/tags").is_some()
    );
    let app_caller = crate::accounts::Caller {
        role: crate::accounts::Role::App,
        key: None,
    };
    assert!(
        crate::access::decide_path(&s, &app_caller, &axum::http::Method::GET, "/discover/explore").is_some()
    );
    assert!(crate::access::decide_path(
        &s,
        &app_caller,
        &axum::http::Method::GET,
        "/discover/explore/tags"
    )
    .is_some());
}

#[tokio::test]
async fn discover_explore_serves_trending_concerts_podcasts_new_and_dedups_owned() {
    use axum::{extract::Query, routing::get, Json, Router};
    use std::collections::HashMap;

    const MBID_LIB: &str = "11111111-1111-4111-8111-111111111111";
    const MBID_BM: &str = "22222222-2222-4222-8222-222222222222";
    const MBID_FRESH: &str = "33333333-3333-4333-8333-333333333333";
    const MBID_ALB: &str = "44444444-4444-4444-8444-444444444444";
    const MBID_ART: &str = "55555555-5555-4555-8555-555555555555";
    const LISTENER: &str = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";

    let pinakes_mock = Router::new().route(
        "/v1/search",
        get(|Query(q): Query<HashMap<String, String>>| async move {
            let t = q.get("type").map(String::as_str).unwrap_or("");
            let w = q.get("window").map(String::as_str).unwrap_or("");
            let author = q.get("author").map(String::as_str).unwrap_or("");
            let items = if !author.is_empty() || t == "MusicRecording" || t.is_empty() {
                if !author.is_empty() {
                    vec![serde_json::json!({
                        "id": "card-yours",
                        "uri": format!("https://musicbrainz.org/recording/{MBID_LIB}"),
                        "type": "MusicRecording",
                        "name": if w == "24h" { "Owned Song 24h" } else { "Owned Song" },
                        "mbid": MBID_LIB,
                        "status": "ok"
                    })]
                } else {
                    vec![
                        serde_json::json!({
                            "id": "card-lib",
                            "uri": format!("https://musicbrainz.org/recording/{MBID_LIB}"),
                            "type": "MusicRecording",
                            "name": "Owned Song",
                            "mbid": MBID_LIB,
                            "status": "ok"
                        }),
                        serde_json::json!({
                            "id": "card-bm",
                            "uri": format!("https://musicbrainz.org/recording/{MBID_BM}"),
                            "type": "MusicRecording",
                            "name": "Bookmarked Song",
                            "mbid": MBID_BM,
                            "status": "ok"
                        }),
                        serde_json::json!({
                            "id": "card-bm-2",
                            "uri": format!("https://musicbrainz.org/recording/{MBID_BM}"),
                            "type": "MusicRecording",
                            "name": "Bookmarked Song Repeat",
                            "mbid": MBID_BM,
                            "status": "ok"
                        }),
                        serde_json::json!({
                            "id": "card-fresh",
                            "uri": format!("https://musicbrainz.org/recording/{MBID_FRESH}"),
                            "type": "MusicRecording",
                            "name": if w == "24h" { "Fresh 24h Song" } else { "Fresh 7d Song" },
                            "mbid": MBID_FRESH,
                            "status": "ok"
                        }),
                        serde_json::json!({
                            "id": "card-fresh-2",
                            "uri": "https://musicbrainz.org/recording/66666666-6666-4666-8666-666666666666",
                            "type": "MusicRecording",
                            "name": "Fresh Second Song",
                            "mbid": "66666666-6666-4666-8666-666666666666",
                            "status": "ok"
                        }),
                    ]
                }
            } else if t == "MusicAlbum" {
                vec![serde_json::json!({
                    "id": "card-alb",
                    "uri": format!("https://musicbrainz.org/release-group/{MBID_ALB}"),
                    "type": "MusicAlbum",
                    "name": "Fresh Album",
                    "status": "ok"
                })]
            } else if t == "MusicGroup" {
                vec![serde_json::json!({
                    "id": "card-art",
                    "uri": format!("https://musicbrainz.org/artist/{MBID_ART}"),
                    "type": "MusicGroup",
                    "name": "Fresh Artist",
                    "status": "ok"
                })]
            } else if t == "PodcastSeries" {
                vec![serde_json::json!({
                    "id": "card-pod",
                    "uri": "https://example.com/pod/1",
                    "type": "PodcastSeries",
                    "name": "Tape Notes",
                    "status": "ok"
                })]
            } else {
                vec![]
            };
            Json(serde_json::json!({"items": items, "total": items.len()}))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, pinakes_mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = crate::tests::state_with(
        dir.path(),
        Some("owner-secret"),
        pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        },
    )
    .await;
    s.set_contact("test@example.org").unwrap();
    s.set_test_owner(Some("zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o"));
    {
        let lib = s.library.lock().unwrap();
        let rec_mbid = pm_model::Mbid::parse(MBID_LIB).unwrap();
        let track = pm_model::Track {
            id: None,
            title: "Owned Song".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Artist".into(),
                mbid: Some(pm_model::Mbid::parse(MBID_ART).unwrap()),
            }],
            album: Some(pm_model::Album {
                id: None,
                title: "Owned Album".into(),
                album_artist: Some("Artist".into()),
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
                path: dir.path().join("owned.flac"),
                size_bytes: 1000,
                mtime_unix: 1,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(180_000),
            },
            recording_mbid: Some(rec_mbid),
            isrc: None,
            acoustid: None,
            canonical: Some((
                pm_model::MusicUri::Recording { mbid: rec_mbid },
                pm_model::Confidence::TaggedMbid,
            )),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        lib.upsert_track(&track).unwrap();
        let bm_uri = format!("https://musicbrainz.org/recording/{MBID_BM}");
        lib.add_bookmark(&pm_pubky::schemas::Bookmark::id_of(&bm_uri), &bm_uri, 1)
            .unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({"people": [{"key": LISTENER, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
        )
        .unwrap();
    }

    let app = crate::router(s.clone());
    let get = |uri: &str, tok: &str| {
        let app = app.clone();
        let uri = uri.to_string();
        let tok = tok.to_string();
        async move {
            let r = app
                .oneshot(
                    Request::builder()
                        .uri(&uri)
                        .header("authorization", format!("Bearer {tok}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let st = r.status();
            let v: serde_json::Value =
                serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap();
            (st, v)
        }
    };

    // Trending songs via /v1/discover/explore filters out owned + bookmarked tracks and passes window
    let (st, ts24) = get("/v1/discover/explore/trending-songs?window=24h", "owner-secret").await;
    assert_eq!(st, StatusCode::OK, "{ts24}");
    let titles: Vec<&str> = ts24["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|i| i["title"].as_str())
        .collect();
    assert_eq!(
        titles,
        vec!["Fresh 24h Song", "Fresh Second Song"],
        "library & bookmarked songs excluded: {ts24}"
    );

    // New row excludes owned + bookmarked tracks (and fetches deep enough that leading owned items don't starve limit); Yours keeps them
    let (st, news) = get("/v1/discover/explore/new?limit=2", "owner-secret").await;
    assert_eq!(st, StatusCode::OK, "{news}");
    assert_eq!(
        news["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["title"].as_str())
            .collect::<Vec<_>>(),
        vec!["Fresh 7d Song", "Fresh Second Song"],
        "{news}"
    );
    assert!(
        crate::sync::is_backed_up("discover.layout"),
        "discover.layout must be included in backed-up settings"
    );

    let (st, yours) = get("/v1/home/yours", "owner-secret").await;
    assert_eq!(st, StatusCode::OK, "{yours}");
    assert_eq!(
        yours["items"][0]["title"], "Owned Song",
        "yours never hides owner's songs"
    );

    // Listener reaches trending-albums, trending-artists, podcasts, new, and concerts (no location prompt)
    let l_tok = crate::accounts::mint(&s, LISTENER).unwrap();
    for path in [
        "/v1/discover/explore/trending-albums",
        "/v1/discover/explore/trending-artists",
        "/v1/discover/explore/podcasts",
        "/v1/discover/explore/new",
    ] {
        let (st, v) = get(path, &l_tok).await;
        assert_eq!(st, StatusCode::OK, "{path}: {v}");
        assert!(!v["items"].as_array().unwrap().is_empty(), "{path}: {v}");
    }
    let (st, oc) = get("/v1/discover/explore/concerts", "owner-secret").await;
    assert_eq!(st, StatusCode::OK, "{oc}");
    assert_eq!(oc["needs"], "location");
    let (st, lc) = get("/v1/discover/explore/concerts", &l_tok).await;
    assert_eq!(st, StatusCode::OK, "{lc}");
    assert_eq!(lc["needs"], "location", "listener can set their own city: {lc}");
}

#[tokio::test]
async fn shared_following_isolates_owner_and_listener_and_tracks_unchecked_bookmarks() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("owner-secret")).await;
    let owner_key = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
    let listener_key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({"people": [{"key": listener_key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
        )
        .unwrap();

    // Seed owner with >50 unknown bookmarks (notes) so X-Unchecked-Bookmarks header fires (`s M2`/`l M4`/`t 10`)
    {
        let lib = s.library.lock().unwrap();
        for i in 0..60i64 {
            let pid = pm_pubky::ids::timestamp_id(1_792_600_000_000_000 + i * 1000);
            let uri = format!("pubky://{owner_key}/pub/social/v1/posts/{pid}");
            lib.add_bookmark(&pm_pubky::schemas::Bookmark::id_of(&uri), &uri, i)
                .unwrap();
        }
    }
    // Seed listener with their OWN distinct bookmark (none of owner's 60) + confirmed mark
    let listener_bm = format!(
        "pubky://{owner_key}/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(1_792_700_000_000_000)
    );
    struct ConnectedBmHs(String);
    #[async_trait::async_trait]
    impl crate::personal::PersonalHomeserver for ConnectedBmHs {
        fn connected(&self, _key: &str) -> bool {
            true
        }
        async fn disconnect(&self, _key: &str) -> Result<(), String> {
            Ok(())
        }
        async fn bookmarks(
            &self,
            _key: &str,
            known: &[(String, i64)],
        ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
            let mut out = known.to_vec();
            if !out.iter().any(|(u, _)| u == &self.0) {
                out.push((self.0.clone(), 1));
            }
            Ok(out)
        }
        async fn put_bookmark(
            &self,
            _key: &str,
            _uri: &str,
            _at: i64,
        ) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn delete_bookmark(
            &self,
            _key: &str,
            _uri: &str,
        ) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn list(
            &self,
            _key: &str,
            _dir: &str,
            _expected: bool,
        ) -> Result<Vec<String>, crate::personal::PersonalError> {
            Ok(Vec::new())
        }
        async fn read(
            &self,
            _key: &str,
            _path: &str,
        ) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
            Ok(Some(br#"{"kind":"post"}"#.to_vec()))
        }
        async fn write(
            &self,
            _key: &str,
            _path: &str,
            _body: &serde_json::Value,
        ) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn remove(&self, _key: &str, _path: &str) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
    }
    s.set_personal_homeserver(Arc::new(ConnectedBmHs(listener_bm.clone())));
    s.library
        .lock()
        .unwrap()
        .set_setting(
            &format!("person.{listener_key}.bookmarks"),
            &serde_json::json!({"items": [{"uri": listener_bm, "at": 1}], "lost": false}).to_string(),
        )
        .unwrap();
    crate::personal::mark_collection_marks(&s, listener_key, std::slice::from_ref(&listener_bm), &[])
        .unwrap();

    // Cleanup helper test: Subsonic updatePlaylist public=false & deletePlaylist enqueue cleanup (`s M1`, `t 6`)
    {
        let sub_dir = tempfile::tempdir().unwrap();
        let hs = Arc::new(crate::sync::FakeOwnerHs::new(owner_key));
        let pl_s = state(sub_dir.path(), None).await;
        pl_s.set_owner_hs(hs.clone());
        pl_s.library
            .lock()
            .unwrap()
            .set_setting(crate::sync::OWNER_Z32_KEY, owner_key)
            .unwrap();
        let pl_app = router(pl_s.clone());
        let (_, c1) = call(
            &pl_app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "Sub1"})),
        )
        .await;
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        let (_, c2) = call(
            &pl_app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "Sub2"})),
        )
        .await;
        let id2 = c2["summary"]["id"].as_str().unwrap().to_string();
        let mut tag_paths = Vec::new();
        for id in [&id1, &id2] {
            let (st, _) = call(
                &pl_app,
                "PUT",
                &format!("/v1/playlists/{id}/visibility"),
                Some(serde_json::json!({"public": true})),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
            let uri = format!("pubky://{owner_key}/pub/social/v1/posts/{id}");
            let (t, tid) = crate::tags::make_tag_url(&uri, "subtag").unwrap();
            let path = format!("{}{tid}.json", pm_pubky::v1::tags_dir());
            hs.write_pub(&path, &serde_json::to_vec(&t).unwrap());
            tag_paths.push(path);
        }
        // Hold owner_hs_pass briefly so closed_deleted state can be inspected deterministically right after Subsonic calls
        let guard = pl_s.owner_hs_pass.lock().await;
        let (_, _) = call(
            &pl_app,
            "GET",
            &format!(
                "/rest/updatePlaylist.view?f=json&u=a&t=1&s=1&v=1.16.1&c=test&playlistId={id1}&public=false"
            ),
            None,
        )
        .await;
        let (_, _) = call(
            &pl_app,
            "GET",
            &format!("/rest/deletePlaylist.view?f=json&u=a&t=1&s=1&v=1.16.1&c=test&id={id2}"),
            None,
        )
        .await;
        assert!(crate::playlists::closed_deleted(&pl_s.library.lock().unwrap())
            .iter()
            .any(|u| u.contains(&id1)));
        assert!(crate::playlists::closed_deleted(&pl_s.library.lock().unwrap())
            .iter()
            .any(|u| u.contains(&id2)));
        drop(guard);
        // Spawned background tasks finish cleaning both public posts & remote tags
        for _ in 0..40 {
            if tag_paths
                .iter()
                .all(|p| !hs.pub_files.lock().unwrap().contains_key(p))
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        for p in &tag_paths {
            assert!(
                !hs.pub_files.lock().unwrap().contains_key(p),
                "Subsonic close/delete cleans remote tag {p}"
            );
        }
    }

    let app = router(s.clone());
    let l_tok = crate::accounts::mint(&s, listener_key).unwrap();
    let listener_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/shared/following?fresh=1")
                .header("authorization", format!("Bearer {l_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(listener_resp.status(), StatusCode::OK);
    assert!(
        listener_resp.headers().get("x-unchecked-bookmarks").is_none(),
        "listener only has 1 bookmark, independent of owner's 60"
    );
    let l_bytes = axum::body::to_bytes(listener_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let l_rows: serde_json::Value = serde_json::from_slice(&l_bytes).unwrap();
    assert_eq!(l_rows.as_array().unwrap().len(), 1);
    assert_eq!(l_rows[0]["link"], listener_bm);
}

#[tokio::test]
async fn describe_names_shared_pubky_collection_cards() {
    let known_uri =
        "pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/0035WKVKQDHSM";
    let pending_uri =
        "pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/0035WKVKQDHSN";
    let unknown_uri =
        "pubky://zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o/pub/social/v1/posts/0035WKVKQDHSP";
    let card = serde_json::json!([
        {
            "id": "col-card-1",
            "uri": known_uri,
            "status": "ok",
            "type": "MusicPlaylist",
            "type_path": ["Thing", "CreativeWork", "MusicPlaylist"],
            "name": "Late Night Dub",
            "image": "https://example.org/dub.jpg",
            "site": "Pubky",
            "also_on": [],
            "collections": 2,
            "open_in": [],
            "credits": []
        },
        {
            "id": "col-card-pending",
            "uri": pending_uri,
            "status": "pending",
            "type": "MusicPlaylist",
            "type_path": ["Thing", "CreativeWork", "MusicPlaylist"],
            "name": null,
            "image": null,
            "site": "Pubky",
            "also_on": [],
            "collections": 0,
            "open_in": [],
            "credits": []
        }
    ])
    .to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let asked2 = asked.clone();
    let named = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let named2 = named.clone();
    let mock = Router::new()
        .route(
            "/v1/resources/lookup",
            post(move |body: String| {
                asked2.lock().unwrap().push(body);
                let card = card.clone();
                async move { ([(header::CONTENT_TYPE, "application/json")], card) }
            }),
        )
        .route(
            "/nexus/v0/stream/users/by_ids",
            post(move |Json(b): Json<serde_json::Value>| {
                named2.lock().unwrap().push(b.clone());
                async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap_or_default();
                    let list: Vec<_> = ids
                        .into_iter()
                        .filter(|id| id == "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy")
                        .map(|id| {
                            serde_json::json!({
                                "details": {"id": id, "name": "Ada", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })
                        })
                        .collect();
                    Json(list)
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    s.set_test_owner(Some("ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"));
    let app = router(s);
    let body = serde_json::json!({"uris": [known_uri, unknown_uri, pending_uri]});
    let (st, v) = call(&app, "POST", "/v1/discover/describe", Some(body.clone())).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let v = v.as_array().unwrap();
    assert_eq!(v.len(), 3);
    assert_eq!(v[0]["kind"], "playlist", "{}", v[0]);
    assert_eq!(v[0]["title"], "Late Night Dub", "{}", v[0]);
    assert_eq!(v[0]["artist"], "Ada", "{}", v[0]);
    assert_eq!(v[0]["image"], "https://example.org/dub.jpg", "{}", v[0]);
    assert_eq!(v[0]["site"], "Pubky", "{}", v[0]);
    assert_eq!(v[0]["pinakes_id"], "col-card-1", "{}", v[0]);
    assert_eq!(v[0]["page"], known_uri, "{}", v[0]);
    assert!(v[1]["title"].is_null(), "{}", v[1]);
    assert_eq!(v[1]["site"], "Pubky", "{}", v[1]);
    assert!(v[2]["pinakes_id"].is_null(), "{}", v[2]);
    assert!(v[2]["title"].is_null(), "{}", v[2]);
    assert_eq!(v[2]["kind"], "other", "{}", v[2]);
    assert_eq!(v[2]["site"], "Pubky", "{}", v[2]);

    {
        let named = named.lock().unwrap();
        assert!(!named.is_empty(), "Nexus was asked for the creator's name");
        assert!(
            named.iter().all(|b| b.get("viewer_id").is_none()),
            "the owner's key went to Nexus: {named:?}"
        );
    }

    asked.lock().unwrap().clear();
    let (st, again) = call(&app, "POST", "/v1/discover/describe", Some(body)).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(again[0]["kind"], "playlist");
    assert_eq!(again[0]["title"], "Late Night Dub");
    let asked = asked.lock().unwrap();
    assert!(
        !asked.iter().any(|b| b.contains("0035WKVKQDHSM")),
        "asked again for cached shared collection card: {asked:?}"
    );
}

#[tokio::test]
async fn describe_does_not_cache_shared_collection_without_creator_when_nexus_fails() {
    let known_uri =
        "pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/0035WKVKQDHSM";
    let card = serde_json::json!([{
        "id": "col-card-1",
        "uri": known_uri,
        "status": "ok",
        "type": "MusicPlaylist",
        "type_path": ["Thing", "CreativeWork", "MusicPlaylist"],
        "name": "Late Night Dub",
        "image": "https://example.org/dub.jpg",
        "site": "Pubky",
        "also_on": [],
        "collections": 2,
        "open_in": [],
        "credits": []
    }])
    .to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let nexus_fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let nexus_fail2 = nexus_fail.clone();
    let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let asked2 = asked.clone();
    let mock = Router::new()
        .route(
            "/v1/resources/lookup",
            post(move |body: String| {
                asked2.lock().unwrap().push(body);
                let card = card.clone();
                async move { ([(header::CONTENT_TYPE, "application/json")], card) }
            }),
        )
        .route(
            "/nexus/v0/stream/users/by_ids",
            post(move |Json(b): Json<serde_json::Value>| {
                let fail = nexus_fail2.load(std::sync::atomic::Ordering::SeqCst);
                async move {
                    if fail {
                        return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!([])));
                    }
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap_or_default();
                    let list: Vec<_> = ids
                        .into_iter()
                        .filter(|id| id == "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy")
                        .map(|id| {
                            serde_json::json!({
                                "details": {"id": id, "name": "Ada", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })
                        })
                        .collect();
                    (StatusCode::OK, Json(serde_json::json!(list)))
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s);
    let body = serde_json::json!({"uris": [known_uri]});

    // While Nexus fails, the card resolves its title/kind/site without caching artist=null.
    let (st, first) = call(&app, "POST", "/v1/discover/describe", Some(body.clone())).await;
    assert_eq!(st, StatusCode::OK, "{first}");
    assert_eq!(first[0]["title"], "Late Night Dub");
    assert!(first[0]["artist"].is_null(), "{}", first[0]);

    // Once Nexus recovers, the next call must populate the creator and cache the full entry.
    nexus_fail.store(false, std::sync::atomic::Ordering::SeqCst);
    let (st, second) = call(&app, "POST", "/v1/discover/describe", Some(body.clone())).await;
    assert_eq!(st, StatusCode::OK, "{second}");
    assert_eq!(second[0]["artist"], "Ada", "{}", second[0]);

    asked.lock().unwrap().clear();
    let (st, third) = call(&app, "POST", "/v1/discover/describe", Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{third}");
    assert_eq!(third[0]["artist"], "Ada", "{}", third[0]);
    assert!(
        asked.lock().unwrap().is_empty(),
        "completed card should now stay cached"
    );
}

/// Everything that means "tagged on Pubky" asks Pinakes for just that (`referenced=true`): without it
/// Pinakes also finds MusicBrainz's genres, on music nobody tagged. Words and trending don't need it.
#[tokio::test]
async fn searches_by_tags_ask_only_for_what_people_tagged() {
    const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    let _home_lock = HOME_TEST_LOCK.lock().await;
    let asked: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let noted = asked.clone();
    let search = move |axum::extract::RawQuery(q): axum::extract::RawQuery| async move {
        let q = q.unwrap_or_default();
        noted.lock().unwrap().push(q.clone());
        if q.contains("sort=trending") {
            // (the trends then come from all tags)
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        Json(serde_json::json!({ "items": [] })).into_response()
    };
    let mock = Router::new()
        .route("/v1/search", get(search))
        .layer(axum::middleware::from_fn(pinakes_search_parameters));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        nexus_base: format!("{base}/nexus"),
        pinakes_base: base,
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());
    let types = pm_pubky::pinakes::music_types().replace(',', "%2C");
    let friends = format!("/v1/discover/friends/{ME}?limit=5");
    let everyone = serde_json::json!({ "reach": "all", "tags": ["techno", "dub"], "match": "all" });
    let cases: Vec<(&str, &str, Option<serde_json::Value>, String)> = vec![
        (
            "GET",
            "/v1/search?q=%23techno&in=pubky&limit=5",
            None,
            format!("type={types}&tags=techno&facet=type&collapse=group&referenced=true&limit=5"),
        ),
        (
            "GET",
            "/v1/search?q=techno&in=pubky&limit=5",
            None,
            format!("type={types}&tags=techno&collapse=group&referenced=true&limit=5"),
        ),
        (
            "GET",
            "/v1/search?q=dub&in=pubky&limit=5",
            None,
            format!("q=dub&type={types}&facet=type&collapse=group&limit=5"),
        ),
        (
            "GET",
            "/v1/home/tag?labels=techno&limit=5",
            None,
            "tags=techno&match=all&facet=tags&collapse=group&referenced=true&limit=5".into(),
        ),
        (
            "GET",
            "/v1/home/tags?limit=5",
            None,
            "type=MusicRecording&facet=tags&referenced=true&limit=1".into(),
        ),
        (
            "GET",
            "/v1/home/new?limit=5",
            None,
            "sort=recent&referenced=true&limit=15".into(),
        ),
        (
            "GET",
            "/v1/home/trending-songs?limit=5",
            None,
            "type=MusicRecording&sort=trending&window=7d&collapse=group&limit=5".into(),
        ),
        (
            "GET",
            "/v1/discover/tag/techno?limit=5",
            None,
            "tags=music%2Ctechno&match=all&referenced=true&limit=5".into(),
        ),
        (
            "GET",
            "/v1/discover/trends?limit=5",
            None,
            "tags=music&sort=activity&facet=tags&referenced=true&limit=5".into(),
        ),
        (
            "GET",
            &friends,
            None,
            format!("tags=music&reach=following&viewer={ME}&referenced=true&limit=5"),
        ),
        (
            "POST",
            "/v1/smart/preview",
            Some(everyone),
            "tags=dub%2Ctechno&match=all&referenced=true&limit=100".into(),
        ),
    ];
    for (method, uri, body, want) in cases {
        asked.lock().unwrap().clear();
        let mut req = axum::http::Request::builder().method(method).uri(uri);
        let body = match body {
            Some(b) => {
                req = req.header("content-type", "application/json");
                axum::body::Body::from(b.to_string())
            }
            None => axum::body::Body::empty(),
        };
        let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        // (a search answers while its sources do)
        let _ = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let asked = asked.lock().unwrap().clone();
        assert!(
            asked.contains(&want),
            "{method} {uri}\nwant {want}\nasked {asked:#?}"
        );
    }
}

#[tokio::test]
async fn node_song_identity_pr1_merges_smart_tag_page_and_bookmarks_by_exact_id_and_play_order() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    const ISRC_1: &str = "GBSIN0000010";
    const ISRC_REMIX: &str = "GBREM0000011";
    const ISRC_AMB_A: &str = "GBA000000010";
    const ISRC_AMB_B: &str = "GBA000000011";
    const ISRC_AMB_C: &str = "GBA000000012";
    const R1: &str = "21111111-1111-4111-8111-111111111101";
    const R2: &str = "21111111-1111-4111-8111-111111111102";
    const R3: &str = "21111111-1111-4111-8111-111111111103";
    const R4: &str = "21111111-1111-4111-8111-111111111104";

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let down = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let pinakes_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let tidal_103_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let down2 = down.clone();
    let pinakes_calls2 = pinakes_calls.clone();
    let pinakes_calls3 = pinakes_calls.clone();
    let tidal_103_calls2 = tidal_103_calls.clone();
    let mock = Router::new()
        .route(
            "/tracks/{id}",
            get({
                let down = down2.clone();
                let tidal_103 = tidal_103_calls2.clone();
                move |Path(id): Path<String>| {
                    let down = down.clone();
                    let tidal_103 = tidal_103.clone();
                    async move {
                        if down.load(std::sync::atomic::Ordering::SeqCst) {
                            return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({}))).into_response();
                        }
                        if id == "103" {
                            tidal_103.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        }
                        let (title, album, cover, isrc) = match id.as_str() {
                            "101" => ("Song One", "Single EP", "1111-1111", Some(ISRC_1)),
                            "102" => ("Song One", "Club Remix", "1111-2222", Some(ISRC_REMIX)),
                            "103" => ("Song One", "Unidentified", "1111-3333", None),
                            "301" => ("Chain A", "Album A", "3333-1111", Some(ISRC_AMB_A)),
                            "302" => ("Chain B", "Album B", "3333-2222", Some(ISRC_AMB_B)),
                            "303" => ("Chain C", "Album C", "3333-3333", Some(ISRC_AMB_C)),
                            _ => ("X", "Y", "0000-0000", None),
                        };
                        Json(serde_json::json!({
                            "data": {
                                "id": id,
                                "type": "tracks",
                                "attributes": { "title": title, "isrc": isrc, "duration": "PT3M" },
                                "albumTitle": album,
                                "cover": cover
                            },
                            "id": id.parse::<u64>().unwrap_or(1),
                            "title": title,
                            "duration": 180,
                            "isrc": isrc,
                            "streamReady": true,
                            "album": { "id": 900 + id.parse::<u64>().unwrap_or(1), "title": album, "cover": cover },
                            "artists": [{ "id": 1, "name": "Same Artist" }]
                        }))
                        .into_response()
                    }
                }
            }),
        )
        .route(
            "/track/get",
            get({
                let down = down2.clone();
                move |Query(q): Query<std::collections::HashMap<String, String>>| {
                    let down = down.clone();
                    async move {
                        if down.load(std::sync::atomic::Ordering::SeqCst) {
                            return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({}))).into_response();
                        }
                        let tid = q.get("track_id").map(String::as_str).unwrap_or("");
                        let (album, img, isrc) = match tid {
                            "201" => ("Full Album", "https://static.qobuz.com/images/201.jpg", Some(ISRC_1)),
                            "203" => ("Other No ISRC", "https://static.qobuz.com/images/203.jpg", None),
                            _ => ("Album", "https://static.qobuz.com/images/0.jpg", None),
                        };
                        Json(serde_json::json!({
                            "id": tid.parse::<u64>().unwrap_or(1),
                            "title": "Song One",
                            "duration": 180,
                            "isrc": isrc,
                            "streamable": true,
                            "performer": { "id": 2, "name": "Same Artist" },
                            "album": { "id": format!("qa-{tid}"), "title": album, "image": { "large": img } }
                        }))
                        .into_response()
                    }
                }
            }),
        )
        .route(
            "/ws/2/isrc/{code}",
            get(|Path(code): Path<String>| async move {
                let recs: Vec<&str> = match code.as_str() {
                    "GBSIN0000010" => vec![R1],
                    "GBREM0000011" => vec![R2],
                    "GBA000000010" => vec![R1, R2],
                    "GBA000000011" => vec![R2, R3],
                    "GBA000000012" => vec![R3, R4],
                    _ => vec![],
                };
                let body: Vec<_> = recs
                    .into_iter()
                    .map(|id| serde_json::json!({"id": id, "title": "Rec", "artist-credit": []}))
                    .collect();
                Json(serde_json::json!({ "recordings": body }))
            }),
        )
        .route(
            "/v1/search",
            get({
                let pc = pinakes_calls2.clone();
                move || {
                    let pc = pc.clone();
                    async move {
                        pc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Json(serde_json::json!({
                            "items": [
                                {
                                    "id": "card-t1",
                                    "uri": "https://tidal.com/track/101",
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Song One",
                                    "artist": "Same Artist",
                                    "album": "Single EP",
                                    "image": "https://resources.tidal.com/images/1111/1111/640x640.jpg",
                                    "isrc": ISRC_1,
                                    "site": "TIDAL",
                                    "also_on": []
                                },
                                {
                                    "id": "card-q1",
                                    "uri": "https://open.qobuz.com/track/201",
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Song One",
                                    "artist": "Same Artist",
                                    "album": "Full Album",
                                    "image": "https://static.qobuz.com/images/201.jpg",
                                    "isrc": ISRC_1,
                                    "site": "Qobuz",
                                    "also_on": []
                                },
                                {
                                    "id": "card-no-isrc-1",
                                    "uri": "https://tidal.com/track/103",
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Song One",
                                    "artist": "Same Artist",
                                    "site": "TIDAL",
                                    "also_on": []
                                },
                                {
                                    "id": "card-no-isrc-2",
                                    "uri": "https://open.qobuz.com/track/203",
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Song One",
                                    "artist": "Same Artist",
                                    "site": "Qobuz",
                                    "also_on": []
                                }
                            ],
                            "facets": { "tags": [] }
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/resources/lookup",
            axum::routing::post({
                let pc = pinakes_calls3.clone();
                move || {
                    let pc = pc.clone();
                    async move {
                        pc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Json(serde_json::json!([]))
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: base.clone(),
        nexus_base: format!("{base}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky.clone()).await;
    s.set_contact("test@example.org").unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/ws/2");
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
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(
            qobuz::STATE_KEY,
            r#"{"enabled": true, "quality": "max", "session": {"token": "tq", "hires": true}}"#,
        )
        .unwrap();
        lib.set_setting(
            "tidal.user",
            r#"{"access_token": "tt", "expires_at": 4000000000, "country": "DE"}"#,
        )
        .unwrap();
        lib.set_setting("me.prefs", r#"{"play_order": ["qobuz", "tidal", "library"]}"#)
            .unwrap();
        lib.add_tag("u1", "https://tidal.com/track/101", "mix", 1)
            .unwrap();
        lib.add_tag("u2", "https://open.qobuz.com/track/201", "mix", 2)
            .unwrap();
        lib.add_tag("u3", "https://open.qobuz.com/track/201", "fromq", 3)
            .unwrap();
        lib.add_tag("u4", "https://tidal.com/track/102", "mix", 4)
            .unwrap();
        lib.add_tag("u5", "https://tidal.com/track/103", "mix", 5)
            .unwrap();
        lib.add_tag("u6", "https://open.qobuz.com/track/203", "mix", 6)
            .unwrap();
        lib.add_bookmark("b1", "https://tidal.com/track/101", 10).unwrap();
        lib.add_bookmark("b2", "https://open.qobuz.com/track/201", 11)
            .unwrap();
    }
    let app = router(s.clone());

    // 1. Tag page merges 101+201 by ISRC (never title+artist -> 103 & 203 stay separate) and
    // includes own-tagged 102 immediately, newest-tagged first: 203 (6), 103 (5), 102 (4), 101+201 (2).
    let (st, tag_pg) = call(&app, "GET", "/v1/home/tag?labels=mix", None).await;
    assert_eq!(st, StatusCode::OK, "{tag_pg}");
    let t_items = tag_pg["items"].as_array().unwrap();
    assert_eq!(
        t_items.len(),
        4,
        "same ISRC joins; no-ISRC same-title stays separate; own 102 included: {tag_pg}"
    );
    let uris_in_order: Vec<&str> = t_items.iter().filter_map(|it| it["uri"].as_str()).collect();
    assert_eq!(
        uris_in_order,
        vec![
            "https://open.qobuz.com/track/203",
            "https://tidal.com/track/103",
            "https://tidal.com/track/102",
            "https://open.qobuz.com/track/201",
        ],
        "{tag_pg}"
    );
    let merged_row = &t_items[3];
    assert_eq!(merged_row["plays_from"]["service"], "qobuz", "{tag_pg}");
    assert_eq!(merged_row["album"], "Full Album", "{tag_pg}");
    assert_eq!(merged_row["playable"], "qobuz:track:201", "{tag_pg}");
    assert_eq!(
        merged_row["sources"]
            .as_array()
            .and_then(|a| a.iter().find(|s| s["service"] == "qobuz"))
            .and_then(|s| s["stream_uri"].as_str()),
        Some("qobuz:track:201"),
        "{tag_pg}"
    );
    assert_eq!(
        merged_row["image"], "https://static.qobuz.com/images/201.jpg",
        "{tag_pg}"
    );

    // 2. Bookmarks stay unmerged without ?merge=1, merge 101+201 with ?merge=1, and NEVER ask Pinakes.
    let _ = call(
        &app,
        "POST",
        "/v1/discover/describe",
        Some(
            serde_json::json!({"uris": ["https://tidal.com/track/101", "https://open.qobuz.com/track/201"]}),
        ),
    )
    .await;
    pinakes_calls.store(0, std::sync::atomic::Ordering::SeqCst);
    let (st, bm_legacy) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert_eq!(st, StatusCode::OK, "{bm_legacy}");
    assert_eq!(
        bm_legacy["other"].as_array().unwrap().len(),
        2,
        "default unmerged bookmarks keep legacy rows: {bm_legacy}"
    );
    assert!(
        bm_legacy["groups"].is_null(),
        "default unmerged bookmarks omit groups: {bm_legacy}"
    );
    let (st, bm) = call(&app, "GET", "/v1/bookmarks?merge=1", None).await;
    assert_eq!(st, StatusCode::OK, "{bm}");
    assert_eq!(bm["other"].as_array().unwrap().len(), 1, "merged bookmarks: {bm}");
    assert_eq!(
        bm["uris"].as_array().unwrap().len(),
        2,
        "all underlying URIs preserved: {bm}"
    );
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert_eq!(
        pinakes_calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "bookmarks must never query Pinakes"
    );

    // 3. Smart collection (reach=me) NEVER asks Pinakes, settles without retrying no-ISRC track 103, and merges 101+201.
    pinakes_calls.store(0, std::sync::atomic::Ordering::SeqCst);
    let (st, sm) = call(
        &app,
        "POST",
        "/v1/smart",
        Some(serde_json::json!({"name": "Identity", "reach": "me", "tags": ["mix"]})),
    )
    .await;
    assert!(st == StatusCode::OK || st == StatusCode::CREATED, "{sm}");
    let sid = sm["id"].as_str().unwrap().to_string();
    let mut got = serde_json::Value::Null;
    for _ in 0..30 {
        let (_, v) = call(&app, "GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        got = v;
        if got["items"].as_array().is_some_and(|a| a.len() == 4)
            && !got["identity_pending"].as_bool().unwrap_or(false)
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let items = got["items"].as_array().unwrap();
    assert_eq!(items.len(), 4, "101+201 merged + 102 + 103 + 203 = 4: {got}");
    assert!(
        !got["identity_pending"].as_bool().unwrap_or(false),
        "smart collection settles cleanly without looping: {got}"
    );
    assert_eq!(
        pinakes_calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "reach=me smart collection must never query Pinakes"
    );
    let calls_103_before = tidal_103_calls.load(std::sync::atomic::Ordering::SeqCst);
    assert!(
        calls_103_before <= 2,
        "no-ISRC track 103 should only be fetched once (got {calls_103_before})"
    );
    for _ in 0..3 {
        let (_, _) = call(&app, "GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    }
    assert_eq!(
        tidal_103_calls.load(std::sync::atomic::Ordering::SeqCst),
        calls_103_before,
        "no-ISRC track 103 must not retry-storm on repeated opens"
    );
    let winner = items
        .iter()
        .find(|it| {
            it["tags"]
                .as_array()
                .is_some_and(|t| t.iter().any(|x| x == "fromq"))
        })
        .unwrap();
    assert_eq!(winner["plays_from"]["service"], "qobuz", "{winner}");
    assert_eq!(winner["album"], "Full Album", "{winner}");
    assert_eq!(
        winner["image"], "https://static.qobuz.com/images/201.jpg",
        "{winner}"
    );

    // Service goes down: cached ISRCs STILL merge!
    down.store(true, std::sync::atomic::Ordering::SeqCst);
    let (st, cached_res) = call(&app, "GET", &format!("/v1/smart/{sid}/tracks"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cached_res["items"].as_array().unwrap().len(), 4, "{cached_res}");
    down.store(false, std::sync::atomic::Ordering::SeqCst);

    // 4. Multi-recording ISRC chaining: A=[R1,R2], B=[R2,R3], C=[R3,R4], plus R1 stay 4 separate rows!
    {
        let lib = s.library.lock().unwrap();
        lib.add_tag("c1", "https://tidal.com/track/301", "chain", 20)
            .unwrap();
        lib.add_tag("c1b", "https://tidal.com/track/301", "onlya", 21)
            .unwrap();
        lib.add_tag("c2", "https://tidal.com/track/302", "chain", 22)
            .unwrap();
        lib.add_tag("c3", "https://tidal.com/track/303", "chain", 23)
            .unwrap();
        lib.add_tag(
            "c4",
            &format!("https://musicbrainz.org/recording/{R1}"),
            "chain",
            24,
        )
        .unwrap();
    }
    let (st, sm2) = call(
        &app,
        "POST",
        "/v1/smart",
        Some(serde_json::json!({"name": "NoChain", "reach": "me", "tags": ["chain"]})),
    )
    .await;
    assert!(st == StatusCode::OK || st == StatusCode::CREATED, "{sm2}");
    let sm2_id = sm2["id"].as_str().unwrap().to_string();
    let mut ch = serde_json::Value::Null;
    for _ in 0..30 {
        let (_, v) = call(&app, "GET", &format!("/v1/smart/{sm2_id}/tracks"), None).await;
        ch = v;
        if ch["items"].as_array().is_some_and(|a| a.len() == 4)
            && !ch["identity_pending"].as_bool().unwrap_or(false)
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    }
    assert!(
        !ch["identity_pending"].as_bool().unwrap_or(false),
        "non-chaining background lookup settles before final check: {ch}"
    );
    let ch_items = ch["items"].as_array().unwrap();
    assert_eq!(
        ch_items.len(),
        4,
        "A=[R1,R2], B=[R2,R3], C=[R3,R4], R1 stay separate: {ch}"
    );
    assert_eq!(
        ch_items
            .iter()
            .filter(|it| it["tags"]
                .as_array()
                .is_some_and(|t| t.iter().any(|x| x == "onlya")))
            .count(),
        1,
        "{ch}"
    );

    // 5. Reopen a fresh NodeState on the same DB with upstreams down: cached identities persist across restarts!
    down.store(true, std::sync::atomic::Ordering::SeqCst);
    drop(app);
    drop(s);
    let s2 = state_with(dir.path(), None, pubky).await;
    let app2 = router(s2.clone());
    let (st, reopened_smart) = call(&app2, "GET", &format!("/v1/smart/{sid}/tracks"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        reopened_smart["items"].as_array().unwrap().len(),
        4,
        "{reopened_smart}"
    );
    let (st, reopened_chain) = call(&app2, "GET", &format!("/v1/smart/{sm2_id}/tracks"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        reopened_chain["items"].as_array().unwrap().len(),
        4,
        "{reopened_chain}"
    );
}

#[tokio::test]
async fn node_song_identity_bookmarks_winner_groups_listener_tags_and_ambig_pinakes() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    const ISRC_1: &str = "GBSIN0000050";
    const R1: &str = "31111111-1111-4111-8111-111111111101";
    const R2: &str = "31111111-1111-4111-8111-111111111102";
    const R3: &str = "31111111-1111-4111-8111-111111111103";

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mock = Router::new()
        .route(
            "/ws/2/isrc/{code}",
            get(|Path(_code): Path<String>| async move {
                (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({}))).into_response()
            }),
        )
        .route(
            "/v1/search",
            get(|| async move {
                Json(serde_json::json!({
                    "items": [
                        {
                            "id": "card-ambig-1",
                            "uri": "https://tidal.com/track/999",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Ambig Song",
                            "artist": "Same Artist",
                            "mbid": R1,
                            "recordings": [R1, R2],
                            "isrc": "GBA000000099",
                            "site": "TIDAL",
                            "also_on": []
                        },
                        {
                            "id": "card-ambig-2",
                            "uri": "https://open.qobuz.com/track/888",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Ambig Song",
                            "artist": "Same Artist",
                            "mbid": R2,
                            "recordings": [R2, R3],
                            "isrc": "GBA000000088",
                            "site": "Qobuz",
                            "also_on": []
                        }
                    ],
                    "facets": { "tags": [] }
                }))
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: base.clone(),
        nexus_base: format!("{base}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/ws/2");

    let u_tidal = "https://tidal.com/track/101";
    let u_qobuz = "https://open.qobuz.com/track/201";
    let u_mb = format!("https://musicbrainz.org/recording/{R1}");
    let lib_track_id: i64;
    let listener_key = "tbepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(
            qobuz::STATE_KEY,
            r#"{"enabled": true, "quality": "max", "session": {"token": "tq", "hires": true}}"#,
        )
        .unwrap();
        lib.set_setting(
            "tidal.user",
            r#"{"access_token": "tt", "expires_at": 4000000000, "country": "DE"}"#,
        )
        .unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({"people": [{"key": listener_key, "access": "music", "music_enabled": true, "added_at": 1}]})
                .to_string(),
        )
        .unwrap();

        let tr = pm_model::Track {
            id: None,
            title: "Library Version".into(),
            artists: vec![],
            album: Some(pm_model::Album {
                id: None,
                title: "Lib Album".into(),
                album_artist: None,
                release_mbid: None,
                release_group_mbid: None,
                year: None,
                upc: None,
                total_discs: None,
            }),
            track_no: Some(1),
            disc_no: None,
            duration_ms: Some(180_000),
            file: pm_model::AudioFile {
                path: dir.path().join("music/lib.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(180_000),
            },
            recording_mbid: pm_model::Mbid::parse(R1).ok(),
            isrc: pm_model::Isrc::parse(ISRC_1).ok(),
            acoustid: None,
            canonical: pm_model::MusicUri::parse(&u_mb)
                .ok()
                .map(|u| (u, pm_model::Confidence::TaggedMbid)),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        let tid = lib.upsert_track(&tr).unwrap();
        lib_track_id = tid.0;

        // Warm exact link identities across 3 entries matching `lib_track` & each other.
        crate::song_identity::save_link_identity(&lib, u_tidal, Some(ISRC_1), Some(R1), None);
        crate::song_identity::save_link_identity(&lib, u_qobuz, Some(ISRC_1), Some(R1), None);
        lib.add_bookmark("bm1", &u_mb, 1).unwrap();
        lib.add_bookmark("bm2", u_tidal, 2).unwrap();
        lib.add_bookmark("bm3", u_qobuz, 3).unwrap();
        lib.set_setting("me.prefs", r#"{"play_order": ["qobuz", "library", "tidal"]}"#)
            .unwrap();

        // Owner-only tag on track 999 (must NOT leak onto a listener's /v1/home/tag response).
        lib.add_tag("ot1", "https://tidal.com/track/999", "ownerprivate", 10)
            .unwrap();
    }
    let app = router(s.clone());
    let l_tok = accounts::mint(&s, listener_key).unwrap();

    // Finding #3a: Qobuz beats Library -> groups[qobuz] keeps all 3 URIs (`mb` inserted first!).
    let (st, bm_qobuz, _) = send_as(&app, "GET", "/v1/bookmarks?merge=1", Some("s3cret"), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{bm_qobuz}");
    assert!(bm_qobuz["tracks"].as_array().unwrap().is_empty(), "{bm_qobuz}");
    assert_eq!(bm_qobuz["other"], serde_json::json!([u_qobuz]), "{bm_qobuz}");
    let q_grp: Vec<String> = serde_json::from_value(bm_qobuz["groups"][u_qobuz].clone()).unwrap();
    assert!(
        q_grp.contains(&u_mb.clone())
            && q_grp.contains(&u_tidal.to_string())
            && q_grp.contains(&u_qobuz.to_string()),
        "Qobuz winner group preserves all 3 stored URIs regardless of order: {q_grp:?}"
    );

    // Reverse bookmark insertion order (`qobuz` first, `mb` last) -> identical 3-URI group.
    {
        let lib = s.library.lock().unwrap();
        lib.remove_bookmark(&u_mb).unwrap();
        lib.remove_bookmark(u_tidal).unwrap();
        lib.remove_bookmark(u_qobuz).unwrap();
        lib.add_bookmark("bm3", u_qobuz, 1).unwrap();
        lib.add_bookmark("bm2", u_tidal, 2).unwrap();
        lib.add_bookmark("bm1", &u_mb, 3).unwrap();
    }
    let (st, bm_qobuz2, _) = send_as(&app, "GET", "/v1/bookmarks?merge=1", Some("s3cret"), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{bm_qobuz2}");
    let q_grp2: Vec<String> = serde_json::from_value(bm_qobuz2["groups"][u_qobuz].clone()).unwrap();
    assert_eq!(
        q_grp2.len(),
        3,
        "reversed insertion order still keeps all 3: {bm_qobuz2}"
    );

    // Finding #3b: Library beats Qobuz -> `tracks` has lib track & `groups["track:<id>"]` has all 3 URIs.
    s.library
        .lock()
        .unwrap()
        .set_setting("me.prefs", r#"{"play_order": ["library", "qobuz", "tidal"]}"#)
        .unwrap();
    let (st, bm_lib, _) = send_as(&app, "GET", "/v1/bookmarks?merge=1", Some("s3cret"), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{bm_lib}");
    assert_eq!(bm_lib["tracks"].as_array().unwrap().len(), 1, "{bm_lib}");
    assert!(bm_lib["other"].as_array().unwrap().is_empty(), "{bm_lib}");
    let lib_grp: Vec<String> =
        serde_json::from_value(bm_lib["groups"][format!("track:{lib_track_id}")].clone()).unwrap();
    assert_eq!(
        lib_grp.len(),
        3,
        "library winner group keeps all 3 URIs: {bm_lib}"
    );
    // Deletion after library-winner group clears ALL 3 bookmarks in both insertion orders.
    for u in &lib_grp {
        let enc: String = url::form_urlencoded::byte_serialize(u.as_bytes()).collect();
        let path = format!("/v1/bookmarks?uri={enc}");
        let (dst, _, _) = send_as(&app, "DELETE", &path, Some("s3cret"), &[], None).await;
        assert_eq!(dst, StatusCode::OK, "delete {u}");
    }
    let (st, bm_empty1, _) = send_as(&app, "GET", "/v1/bookmarks?merge=1", Some("s3cret"), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{bm_empty1}");
    assert!(bm_empty1["tracks"].as_array().unwrap().is_empty(), "{bm_empty1}");
    assert!(bm_empty1["other"].as_array().unwrap().is_empty(), "{bm_empty1}");
    assert!(bm_empty1["uris"].as_array().unwrap().is_empty(), "{bm_empty1}");

    // Reverse insertion order (`qobuz` first, `mb` last) with library winner -> group still deletes cleanly.
    {
        let lib = s.library.lock().unwrap();
        lib.add_bookmark("bm3", u_qobuz, 1).unwrap();
        lib.add_bookmark("bm2", u_tidal, 2).unwrap();
        lib.add_bookmark("bm1", &u_mb, 3).unwrap();
    }
    let (st, bm_lib_rev, _) = send_as(&app, "GET", "/v1/bookmarks?merge=1", Some("s3cret"), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{bm_lib_rev}");
    assert_eq!(bm_lib_rev["tracks"].as_array().unwrap().len(), 1, "{bm_lib_rev}");
    let lib_grp_rev: Vec<String> =
        serde_json::from_value(bm_lib_rev["groups"][format!("track:{lib_track_id}")].clone()).unwrap();
    assert_eq!(lib_grp_rev.len(), 3, "{bm_lib_rev}");
    for u in &lib_grp_rev {
        let enc: String = url::form_urlencoded::byte_serialize(u.as_bytes()).collect();
        let path = format!("/v1/bookmarks?uri={enc}");
        let (dst, _, _) = send_as(&app, "DELETE", &path, Some("s3cret"), &[], None).await;
        assert_eq!(dst, StatusCode::OK, "delete {u}");
    }
    let (st, bm_empty2, _) = send_as(&app, "GET", "/v1/bookmarks?merge=1", Some("s3cret"), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{bm_empty2}");
    assert!(bm_empty2["tracks"].as_array().unwrap().is_empty(), "{bm_empty2}");
    assert!(bm_empty2["uris"].as_array().unwrap().is_empty(), "{bm_empty2}");

    // Finding #5 & #6: Call /v1/home/tag as Owner vs Listener A vs Listener B:
    // - Owner sees ONLY `"ownerprivate"`; Listener A sees ONLY `"listenertaga"`; Listener B sees ONLY `"listenerbtag"`.
    // - Multi-recording Pinakes cards (`999` with `[R1,R2]`, `888` with `[R2,R3]`) persist `id.ambig.link.*`
    //   and NEVER persist `R1` or `R2` into `mbid.of.link.*` or falsely coalesce!
    let listener_b = "obepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({
                "people": [
                    {"key": listener_key, "access": "music", "music_enabled": true, "added_at": 1},
                    {"key": listener_b, "access": "music", "music_enabled": true, "added_at": 2}
                ]
            })
            .to_string(),
        )
        .unwrap();
        let now = pm_library::db::now_unix();
        lib.set_setting(
            &format!("person.{listener_key}.tags"),
            &serde_json::json!({
                "items": [{"id": "la1", "uri": "https://tidal.com/track/999", "label": "listenertaga", "created_at": now, "pending": false}],
                "pending_deletes": [],
                "not_music": [],
                "skipped_posts": {},
                "rechecked_collections": true,
                "rechecked_skipped": true,
                "read_at": now,
                "unread": false
            })
            .to_string(),
        )
        .unwrap();
        lib.set_setting(
            &format!("person.{listener_b}.tags"),
            &serde_json::json!({
                "items": [{"id": "lb1", "uri": "https://tidal.com/track/999", "label": "listenerbtag", "created_at": now, "pending": false}],
                "pending_deletes": [],
                "not_music": [],
                "skipped_posts": {},
                "rechecked_collections": true,
                "rechecked_skipped": true,
                "read_at": now,
                "unread": false
            })
            .to_string(),
        )
        .unwrap();
    }
    let l_b_tok = accounts::mint(&s, listener_b).unwrap();

    let (st, owner_tag_pg, _) =
        send_as(&app, "GET", "/v1/home/tag?labels=rock", Some("s3cret"), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{owner_tag_pg}");
    assert_eq!(
        owner_tag_pg["items"].as_array().unwrap().len(),
        2,
        "ambiguous Pinakes cards must not chain/merge: {owner_tag_pg}"
    );
    let card999_owner = owner_tag_pg["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["uri"] == "https://tidal.com/track/999")
        .unwrap_or_else(|| panic!("missing 999 in owner_tag_pg: {owner_tag_pg}"));
    assert_eq!(
        card999_owner["tags"],
        serde_json::json!(["ownerprivate"]),
        "owner sees only owner tag: {card999_owner}"
    );

    let (st, listener_tag_pg, _) =
        send_as(&app, "GET", "/v1/home/tag?labels=rock", Some(&l_tok), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{listener_tag_pg}");
    let card999_listener = listener_tag_pg["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["uri"] == "https://tidal.com/track/999")
        .unwrap_or_else(|| panic!("missing 999 in listener_tag_pg: {listener_tag_pg}"));
    assert_eq!(
        card999_listener["tags"],
        serde_json::json!(["listenertaga"]),
        "listener A sees only own tag, never owner's or listener B's: {card999_listener}"
    );

    let (st, listener_b_tag_pg, _) =
        send_as(&app, "GET", "/v1/home/tag?labels=rock", Some(&l_b_tok), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{listener_b_tag_pg}");
    let card999_b = listener_b_tag_pg["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["uri"] == "https://tidal.com/track/999")
        .unwrap_or_else(|| panic!("missing 999 in listener_b_tag_pg: {listener_b_tag_pg}"));
    assert_eq!(
        card999_b["tags"],
        serde_json::json!(["listenerbtag"]),
        "listener B sees only own tag, never owner's or listener A's: {card999_b}"
    );

    {
        let lib = s.library.lock().unwrap();
        assert_eq!(
            lib.get_setting("id.ambig.link.https://tidal.com/track/999")
                .unwrap()
                .as_deref(),
            Some("1")
        );
        assert_eq!(
            lib.get_setting("mbid.of.link.https://tidal.com/track/999")
                .unwrap(),
            None,
            "ambiguous Pinakes card must not cache card.mbid as mbid.of.link"
        );
        let keys999 =
            crate::song_identity::keys_for_entry(&lib, "https://tidal.com/track/999", None, None, None);
        assert!(
            keys999.recording.is_none(),
            "keys_for_entry must ignore ambiguous card MBID even with MB down: {keys999:?}"
        );
    }
}

#[tokio::test]
async fn node_song_identity_smart_all_reach_privacy_and_pinakes_no_isrc_negative_cache() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let lookup_uris = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let lookup_uris2 = lookup_uris.clone();
    let lookup_uris_by = lookup_uris.clone();
    const R_CARD: &str = "41111111-1111-4111-8111-111111111101";

    let mock = Router::new()
        .route(
            "/v1/search",
            get(
                |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                    let items = if q.get("tags").is_some_and(|t| t == "pub") {
                        vec![serde_json::json!({
                            "id": "pub-no-isrc",
                            "uri": "https://tidal.com/track/77777",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Public Card Without ISRC",
                            "artist": "Open Artist",
                            "site": "TIDAL",
                            "also_on": []
                        })]
                    } else {
                        Vec::new()
                    };
                    Json(serde_json::json!({
                        "items": items,
                        "facets": { "tags": [] }
                    }))
                },
            ),
        )
        .route(
            "/v1/resources/lookup",
            axum::routing::post({
                let log = lookup_uris2.clone();
                move |Json(body): Json<serde_json::Value>| {
                    let log = log.clone();
                    async move {
                        let uris: Vec<String> = body["uris"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect();
                        let mut cards = Vec::new();
                        {
                            let mut g = log.lock().unwrap();
                            for u in &uris {
                                g.push(u.clone());
                                if u == "https://tidal.com/track/77777" {
                                    cards.push(serde_json::json!({
                                        "id": "pub-no-isrc",
                                        "uri": u,
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Public Card Without ISRC",
                                        "artist": "Open Artist",
                                        "mbid": R_CARD,
                                        "site": "TIDAL",
                                        "also_on": []
                                    }));
                                }
                            }
                        }
                        Json(serde_json::Value::Array(cards))
                    }
                }
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get({
                let log = lookup_uris_by.clone();
                move |Query(q): Query<std::collections::HashMap<String, String>>| {
                    let log = log.clone();
                    async move {
                        if let Some(u) = q.get("uri") {
                            log.lock().unwrap().push(u.clone());
                        }
                        (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#)
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: base.clone(),
        nexus_base: format!("{base}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky).await;
    s.set_contact("test@example.org").unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/ws/2");

    let secret_bm = "https://tidal.com/track/887766";
    let secret_tag = "https://tidal.com/track/887755";
    let secret_pub_tag = "https://tidal.com/track/887744";
    let secret_svc_pin = "https://tidal.com/track/887733";
    let secret_non_svc_pin = "https://musicbrainz.org/recording/51111111-1111-4111-8111-111111111101";
    {
        let lib = s.library.lock().unwrap();
        lib.add_bookmark("priv1", secret_bm, 1).unwrap();
        lib.add_tag("priv2", secret_tag, "privtag", 2).unwrap();
        lib.add_tag("priv3", secret_pub_tag, "pub", 3).unwrap();
    }
    let app = router(s.clone());

    let assert_no_private_pinakes = |asked: &[String], ctx: &str| {
        assert!(
            !asked.iter().any(|u| {
                u.contains("887766")
                    || u.contains("887755")
                    || u.contains("887744")
                    || u.contains("887733")
                    || u.contains("51111111-1111-4111-8111-111111111101")
            }),
            "{ctx}: personal URIs must never reach Pinakes: {asked:?}"
        );
    };

    // 1a. On reach="me", selected personal tags and private service/MBID pins must never reach Pinakes.
    let (st, me_res) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({
            "name": "MePriv",
            "reach": "me",
            "matches": "any",
            "tags": ["privtag"],
            "rules": [{"field": "bookmark", "op": "is", "value": true}],
            "pinned": [secret_svc_pin, secret_non_svc_pin]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{me_res}");
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert_no_private_pinakes(&lookup_uris.lock().unwrap(), "reach=me");

    // 1b. Even with reach="all", personal bookmarks, selected private tags, and private service/MBID
    // pins must NEVER be sent to Pinakes card_for_uri, lookup, or by-uri.
    lookup_uris.lock().unwrap().clear();
    let (st, bm_tracks) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({
            "name": "AllPrivBmAndTag",
            "reach": "all",
            "matches": "any",
            "tags": ["privtag"],
            "rules": [{"field": "bookmark", "op": "is", "value": true}],
            "pinned": [secret_svc_pin, secret_non_svc_pin]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{bm_tracks}");
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert_no_private_pinakes(&lookup_uris.lock().unwrap(), "reach=all personal only");

    // 2. Mixed public + personal on reach="all": public network card ("77777") resolves via Pinakes
    // and records `id.no_isrc_at.*`, settles `identity_pending == false`, and does NOT repeat lookup,
    // while co-occurring personal bookmark / "pub"-tagged personal URI / pins never reach Pinakes.
    lookup_uris.lock().unwrap().clear();
    let pub_preview = serde_json::json!({
        "name": "AllPubMixed",
        "reach": "all",
        "matches": "any",
        "tags": ["pub"],
        "rules": [{"field": "bookmark", "op": "is", "value": true}],
        "pinned": [secret_svc_pin, secret_non_svc_pin]
    });
    let mut final_res = serde_json::Value::Null;
    for _ in 0..30 {
        let (st, v) = call(&app, "POST", "/v1/smart/preview", Some(pub_preview.clone())).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        final_res = v;
        if !final_res["identity_pending"].as_bool().unwrap_or(false) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    }
    assert!(
        !final_res["identity_pending"].as_bool().unwrap_or(false),
        "valid Pinakes card without ISRC must settle identity_pending=false: {final_res}"
    );
    assert_no_private_pinakes(&lookup_uris.lock().unwrap(), "reach=all mixed public+personal");
    {
        let lib = s.library.lock().unwrap();
        assert!(
            lib.get_setting("id.no_isrc_at.https://tidal.com/track/77777")
                .unwrap()
                .is_some(),
            "id.no_isrc_at.* must be persisted for Pinakes card lacking ISRC"
        );
    }
    let count_after_first = lookup_uris
        .lock()
        .unwrap()
        .iter()
        .filter(|u| u.as_str() == "https://tidal.com/track/77777")
        .count();
    assert!(count_after_first >= 1, "{:?}", *lookup_uris.lock().unwrap());
    for _ in 0..3 {
        let (st, poll) = call(&app, "POST", "/v1/smart/preview", Some(pub_preview.clone())).await;
        assert_eq!(st, StatusCode::OK, "{poll}");
        assert!(
            !poll["identity_pending"].as_bool().unwrap_or(false),
            "subsequent opens must stay non-pending: {poll}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    }
    let count_after_polls = lookup_uris
        .lock()
        .unwrap()
        .iter()
        .filter(|u| u.as_str() == "https://tidal.com/track/77777")
        .count();
    assert_eq!(
        count_after_polls, count_after_first,
        "valid Pinakes card without ISRC must not repeat card_for_uri on subsequent polls"
    );
}

#[tokio::test]
async fn node_song_identity_smart_tracks_pending_pinned_and_seeded() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    const ISRC_MIX: &str = "GBMIX0000101";
    const ISRC_LIB: &str = "GBLIB0000102";
    const MB_LIB: &str = "51111111-1111-4111-8111-111111111101";

    let stall_tidal = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stall2 = stall_tidal.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mock = Router::new()
        .route(
            "/tracks/{id}",
            get(move |Path(id): Path<String>| {
                let stall = stall2.clone();
                async move {
                    if stall.load(std::sync::atomic::Ordering::SeqCst) && id == "101" {
                        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    }
                    let (title, isrc) = match id.as_str() {
                        "101" => ("Song One", Some(ISRC_MIX)),
                        "402" => ("Library Song", Some(ISRC_LIB)),
                        _ => ("Other", None),
                    };
                    Json(serde_json::json!({
                        "data": {
                            "id": id,
                            "type": "tracks",
                            "attributes": { "title": title, "isrc": isrc, "duration": "PT3M" },
                            "albumTitle": "Single EP",
                            "cover": "1111-1111"
                        },
                        "id": id.parse::<u64>().unwrap_or(1),
                        "title": title,
                        "duration": 180,
                        "isrc": isrc,
                        "streamReady": true,
                        "album": { "id": 901, "title": "Single EP", "cover": "1111-1111" },
                        "artists": [{ "id": 1, "name": "Same Artist" }]
                    }))
                }
            }),
        )
        .route(
            "/track/get",
            get(|Query(q): Query<std::collections::HashMap<String, String>>| async move {
                let tid = q.get("track_id").map(String::as_str).unwrap_or("");
                Json(serde_json::json!({
                    "id": tid.parse::<u64>().unwrap_or(1),
                    "title": "Song One",
                    "duration": 180,
                    "isrc": ISRC_MIX,
                    "streamable": true,
                    "performer": { "id": 2, "name": "Same Artist" },
                    "album": { "id": "qa-201", "title": "Full Album", "image": { "large": "https://static.qobuz.com/images/201.jpg" } }
                }))
            }),
        )
        .route(
            "/ws/2/isrc/{code}",
            get(|| async move { Json(serde_json::json!({ "recordings": [] })) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: base.clone(),
        nexus_base: format!("{base}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky).await;
    s.set_contact("test@example.org").unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/ws/2");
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
    let lib_tid = {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(
            qobuz::STATE_KEY,
            r#"{"enabled": true, "quality": "max", "session": {"token": "tq", "hires": true}}"#,
        )
        .unwrap();
        lib.set_setting(
            "tidal.user",
            r#"{"access_token": "tt", "expires_at": 4000000000, "country": "DE"}"#,
        )
        .unwrap();
        lib.set_setting("me.prefs", r#"{"play_order": ["qobuz", "tidal", "library"]}"#)
            .unwrap();

        let mut tr = untagged_track(dir.path().join("lib-song.flac"), "Library Song", "Same Artist");
        tr.isrc = Some(pm_model::Isrc::parse(ISRC_LIB).unwrap());
        tr.recording_mbid = Some(MB_LIB.parse().unwrap());
        tr.canonical = Some((
            pm_model::MusicUri::Recording {
                mbid: MB_LIB.parse().unwrap(),
            },
            pm_model::Confidence::ConfirmedByUser,
        ));
        let id = lib.upsert_track(&tr).unwrap().0;

        lib.add_tag("t-slow", "https://tidal.com/track/101", "slowpin", 1)
            .unwrap();
        crate::song_identity::save_link_identity(
            &lib,
            "https://tidal.com/track/402",
            Some(ISRC_LIB),
            None,
            None,
        );
        lib.add_bookmark("bm-svc", "https://tidal.com/track/402", 2)
            .unwrap();
        id
    };
    let app = router(s.clone());

    // 1. GET /v1/smart/{id}/tracks must emit identity_pending: true while async link ISRC lookup runs.
    stall_tidal.store(true, std::sync::atomic::Ordering::SeqCst);
    let (st, sm) = call(
        &app,
        "POST",
        "/v1/smart",
        Some(serde_json::json!({ "name": "PendingSmart", "reach": "me", "tags": ["slowpin"] })),
    )
    .await;
    assert!(st == StatusCode::OK || st == StatusCode::CREATED, "{sm}");
    let sid = sm["id"].as_str().unwrap().to_string();
    let (st, immediate) = call(&app, "GET", &format!("/v1/smart/{sid}/tracks"), None).await;
    assert_eq!(st, StatusCode::OK, "{immediate}");
    assert_eq!(
        immediate["identity_pending"], true,
        "GET /v1/smart/{{id}}/tracks must expose identity_pending=true when lookups are pending: {immediate}"
    );
    stall_tidal.store(false, std::sync::atomic::Ordering::SeqCst);
    let mut settled = false;
    for _ in 0..40 {
        let (_, v) = call(&app, "GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        if !v["identity_pending"].as_bool().unwrap_or(false) {
            settled = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    }
    assert!(settled, "smart tracks lookup must settle identity_pending=false");

    // 2. Pinning an alternate URL (`tidal:101`) when `qobuz:201` is in the pool by play_order (and excluded
    // by year rule unless pinned) + pinning a service URL matching a library track (`tidal:402` -> `lib_tid`)
    // must keep both cleanly without duplicating or dropping.
    {
        let lib = s.library.lock().unwrap();
        lib.add_tag("t-pool-q", "https://open.qobuz.com/track/201", "poolmix", 3)
            .unwrap();
        crate::song_identity::save_link_identity(
            &lib,
            "https://open.qobuz.com/track/201",
            Some(ISRC_MIX),
            None,
            None,
        );
    }
    let (st, pinned_res) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({
            "reach": "me",
            "tags": ["poolmix"],
            "rules": [{ "field": "year", "op": "is", "value": 1900 }],
            "pinned": ["https://tidal.com/track/101", "https://tidal.com/track/402"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pinned_res}");
    let p_items = pinned_res["items"].as_array().unwrap();
    let has_lib = p_items.iter().any(|it| it["track_id"].as_i64() == Some(lib_tid));
    assert!(
        has_lib,
        "pinned service URL matching library track ISRC must keep library track: {pinned_res}"
    );
    let has_qobuz_winner = p_items
        .iter()
        .any(|it| it["plays_from"]["service"].as_str() == Some("qobuz"));
    assert!(
        has_qobuz_winner,
        "pinning non-winner URL must keep coalesced winner row rather than dropping or duplicating: {pinned_res}"
    );
    assert_eq!(
        p_items.len(),
        2,
        "must contain exactly 2 pinned items: {pinned_res}"
    );

    // 3. Seeded smart collection (`seeds` non-empty -> seed_lib_tracks path) with `bookmark: true` rule
    // matches library track via bookmarked service URL + cached ISRC (`https://tidal.com/track/402`).
    let (st, seeded_res) = call(
        &app,
        "POST",
        "/v1/smart/preview",
        Some(serde_json::json!({
            "reach": "me",
            "seeds": [{ "kind": "track", "id": lib_tid, "label": "Library Song" }],
            "rules": [{ "field": "bookmark", "op": "is", "value": true }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{seeded_res}");
    let s_items = seeded_res["items"].as_array().unwrap();
    assert_eq!(
        s_items.len(),
        1,
        "seeded smart collection must match library track via cached-ISRC service bookmark: {seeded_res}"
    );
}

/// A song tagged a moment ago is on that tag's page and found by `#tag` in the library, also while
/// it waits for a match (no MusicBrainz id yet) and without Pubky search.
#[tokio::test]
async fn own_tags_are_on_the_tag_page_and_in_tag_search_before_a_match() {
    let _home_lock = HOME_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    assert!(s.discovery().is_none(), "no contact: no Pubky search");
    let song = |path: &str, title: &str, mbid: Option<pm_model::Mbid>| pm_model::Track {
        id: None,
        title: title.into(),
        artists: vec![pm_model::Artist {
            id: None,
            name: "Aurora Field".into(),
            mbid: None,
        }],
        album: None,
        track_no: None,
        disc_no: None,
        duration_ms: Some(5_000),
        file: pm_model::AudioFile {
            path: dir.path().join(path),
            size_bytes: 1,
            mtime_unix: 0,
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(5_000),
        },
        recording_mbid: mbid,
        isrc: None,
        acoustid: None,
        canonical: mbid.map(|mbid| {
            (
                pm_model::MusicUri::Recording { mbid },
                pm_model::Confidence::TaggedMbid,
            )
        }),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec![],
    };
    let matched_mbid = pm_model::Mbid::parse("0a8e8d55-4b83-4f8a-9732-fbb5ded9f344").unwrap();
    let (waiting, matched, untagged) = {
        let lib = s.library.lock().unwrap();
        (
            lib.upsert_track(&song("a.flac", "Glass River", None)).unwrap().0,
            lib.upsert_track(&song("b.flac", "Slow Comet", Some(matched_mbid)))
                .unwrap()
                .0,
            lib.upsert_track(&song("c.flac", "Paper Moon", None)).unwrap().0,
        )
    };
    let app = router(s.clone());
    let tag = |id: i64, label: &str| serde_json::json!({ "track_id": id, "label": label });
    let ids = |sec: &serde_json::Value| -> Vec<i64> {
        sec["items"]
            .as_array()
            .unwrap_or(&Vec::new())
            .iter()
            .map(|it| it["plays_from"]["id"].as_str().unwrap().parse().unwrap())
            .collect()
    };
    // Before any tag: the page has nothing yet (and is kept for a minute)
    let (st, before) = call(&app, "GET", "/v1/home/tag?labels=chill&limit=60", None).await;
    assert_eq!(st, StatusCode::OK, "{before}");
    assert_eq!(ids(&before), Vec::<i64>::new(), "{before}");
    assert_eq!(before["note"], "Nothing is tagged #chill yet.", "{before}");
    for (id, label) in [(waiting, "chill"), (matched, "chill"), (matched, "night")] {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let (st, r) = call(&app, "PUT", "/v1/tags", Some(tag(id, label))).await;
        assert_eq!(st, StatusCode::OK, "{r}");
    }
    let (_, all) = call(&app, "GET", "/v1/tags?include_pending=true", None).await;
    assert!(
        all["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["pending"] == true),
        "Glass River waits for a match: {all}"
    );

    // The tag page: both songs tagged #chill, the last tagged first, playing from the library
    let (st, page) = call(&app, "GET", "/v1/home/tag?labels=chill&limit=60", None).await;
    assert_eq!(st, StatusCode::OK, "{page}");
    assert_eq!(ids(&page), vec![matched, waiting], "{page}");
    // The row of the song without an identity opens its library page
    let row_page = pm_sources::pages::page_id(page["items"][1]["uri"].as_str().unwrap());
    let (st, item) = call(&app, "GET", &format!("/v1/item/song/{row_page}"), None).await;
    assert_eq!(st, StatusCode::OK, "{item}");
    assert_eq!(item["title"], "Glass River", "{item}");
    assert!(page["needs"].is_null() && page["note"].is_null(), "{page}");
    assert_eq!(page["items"][1]["title"], "Glass River", "{page}");
    assert_eq!(page["items"][1]["plays_from"]["service"], "library", "{page}");
    assert_eq!(
        page["items"][0]["tags"],
        serde_json::json!(["night", "chill"]),
        "{page}"
    );
    // All the labels of a page must be on the song
    let (_, both) = call(&app, "GET", "/v1/home/tag?labels=chill,night", None).await;
    assert_eq!(ids(&both), vec![matched], "{both}");
    // A tag nobody gave still says so
    let (_, none) = call(&app, "GET", "/v1/home/tag?labels=jazz", None).await;
    assert_eq!(none["note"], "Nothing is tagged #jazz yet.", "{none}");
    assert!(!ids(&page).contains(&untagged));

    // Removing the tag takes the song off the page at once
    let (st, r) = call(
        &app,
        "DELETE",
        &format!("/v1/tags?track_id={waiting}&label=chill"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let (_, after) = call(&app, "GET", "/v1/home/tag?labels=chill&limit=60", None).await;
    assert_eq!(ids(&after), vec![matched], "{after}");
    tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    let (st, r) = call(&app, "PUT", "/v1/tags", Some(tag(waiting, "chill"))).await;
    assert_eq!(st, StatusCode::OK, "{r}");

    // `#chill` in the library finds the song that waits for a match too, newest-tagged first
    let lib_hits_for = |uri: String| {
        let app = app.clone();
        async move {
            let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let resp = app.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let text =
                String::from_utf8(resp.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
            let lib_line = text
                .lines()
                .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
                .find(|v| v["source"] == "library")
                .unwrap_or_else(|| panic!("no library line in {text}"));
            let found: Vec<i64> = lib_line["hits"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|h| h["track_id"].as_i64())
                .collect();
            (found, lib_line)
        }
    };
    let (limited, limited_line) = lib_hits_for("/v1/search?q=%23chill&in=library&limit=1".into()).await;
    assert_eq!(
        limited,
        vec![waiting],
        "newest unmatched song must win limit=1 over older matched song: {limited_line}"
    );
    s.notify_library();
    let (found, lib_line) = lib_hits_for("/v1/search?q=%23chill&in=library".into()).await;
    assert_eq!(found, vec![waiting, matched], "{lib_line}");
    assert!(
        lib_line["hits"]
            .as_array()
            .unwrap()
            .iter()
            .all(|h| h["tagged"] == "#chill"),
        "{lib_line}"
    );
}

/// With Pubky search on, the owner's tagged songs still come first, the last tagged first: Pinakes's
/// row for one of them moves up to its place, a song Pinakes doesn't know is added, and other
/// people's songs follow.
#[tokio::test]
async fn own_tags_lead_the_tag_page_with_pubky_search_on() {
    let _home_lock = HOME_TEST_LOCK.lock().await;
    let known = "0a8e8d55-4b83-4f8a-9732-fbb5ded9f344";
    let search = move || async move {
        Json(serde_json::json!({ "items": [
            {"id": "c1", "uri": "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862", "status": "ok", "type": "MusicRecording", "name": "Someone else's song", "site": "musicbrainz.org"},
            {"id": "c2", "uri": format!("https://musicbrainz.org/recording/{known}"), "mbid": known, "status": "ok", "type": "MusicRecording", "name": "Slow Comet", "site": "musicbrainz.org"}
        ], "cursor": null }))
    };
    let mock = Router::new()
        .route("/v1/search", get(search))
        .layer(axum::middleware::from_fn(pinakes_search_parameters));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        nexus_base: format!("{base}/nexus"),
        pinakes_base: base,
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky).await;
    s.set_contact("test@example.org").unwrap();
    assert!(s.discovery().is_some());
    let song = |path: &str, title: &str, mbid: Option<pm_model::Mbid>| pm_model::Track {
        id: None,
        title: title.into(),
        artists: vec![pm_model::Artist {
            id: None,
            name: "Aurora Field".into(),
            mbid: None,
        }],
        album: None,
        track_no: None,
        disc_no: None,
        duration_ms: Some(5_000),
        file: pm_model::AudioFile {
            path: dir.path().join(path),
            size_bytes: 1,
            mtime_unix: 0,
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(5_000),
        },
        recording_mbid: mbid,
        isrc: None,
        acoustid: None,
        canonical: mbid.map(|mbid| {
            (
                pm_model::MusicUri::Recording { mbid },
                pm_model::Confidence::TaggedMbid,
            )
        }),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec![],
    };
    let (matched, waiting) = {
        let lib = s.library.lock().unwrap();
        (
            lib.upsert_track(&song(
                "b.flac",
                "Slow Comet",
                Some(pm_model::Mbid::parse(known).unwrap()),
            ))
            .unwrap()
            .0,
            lib.upsert_track(&song("a.flac", "Glass River", None)).unwrap().0,
        )
    };
    let app = router(s.clone());
    for id in [matched, waiting] {
        let (st, r) = call(
            &app,
            "PUT",
            "/v1/tags",
            Some(serde_json::json!({ "track_id": id, "label": "chill" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{r}");
    }
    let (st, page) = call(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60&suggested=false",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{page}");
    let titles: Vec<&str> = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| it["title"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(
        titles,
        vec!["Glass River", "Slow Comet", "Someone else's song"],
        "{page}"
    );
    assert!(
        page["items"][1]["in_library"].is_object(),
        "Pinakes's row, in the library: {page}"
    );
    assert!(page["items"][2]["in_library"].is_null(), "{page}");
}

/// When Pubky search answers 429 or 503 on a tag page, the owner's own local tagged songs (even
/// unmatched) still appear with `partial: true`, while empty tags keep their error-only response
/// and listeners never see the owner's local tags.
#[tokio::test]
async fn own_tags_stay_on_the_tag_page_with_partial_when_pinakes_fails() {
    let _home_lock = HOME_TEST_LOCK.lock().await;
    let status = Arc::new(std::sync::atomic::AtomicU16::new(503));
    let st_ref = status.clone();
    let mock = Router::new().route(
        "/v1/search",
        get(move || {
            let st_ref = st_ref.clone();
            async move {
                StatusCode::from_u16(st_ref.load(std::sync::atomic::Ordering::SeqCst))
                    .unwrap_or(StatusCode::SERVICE_UNAVAILABLE)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        nexus_base: format!("{base}/nexus"),
        pinakes_base: base,
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky).await;
    s.set_contact("test@example.org").unwrap();
    let known = pm_model::Mbid::parse("0a8e8d55-4b83-4f8a-9732-fbb5ded9f344").unwrap();
    let song = |path: &str, title: &str, mbid: Option<pm_model::Mbid>| pm_model::Track {
        id: None,
        title: title.into(),
        artists: vec![pm_model::Artist {
            id: None,
            name: "Aurora Field".into(),
            mbid: None,
        }],
        album: None,
        track_no: None,
        disc_no: None,
        duration_ms: Some(5_000),
        file: pm_model::AudioFile {
            path: dir.path().join(path),
            size_bytes: 1,
            mtime_unix: 0,
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(5_000),
        },
        recording_mbid: mbid,
        isrc: None,
        acoustid: None,
        canonical: mbid.map(|mbid| {
            (
                pm_model::MusicUri::Recording { mbid },
                pm_model::Confidence::TaggedMbid,
            )
        }),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec![],
    };
    let (matched, waiting) = {
        let lib = s.library.lock().unwrap();
        (
            lib.upsert_track(&song("b.flac", "Slow Comet", Some(known)))
                .unwrap()
                .0,
            lib.upsert_track(&song("a.flac", "Glass River", None)).unwrap().0,
        )
    };
    let app = router(s.clone());
    for id in [matched, waiting] {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let (st, r) = call(
            &app,
            "PUT",
            "/v1/tags",
            Some(serde_json::json!({ "track_id": id, "label": "chill" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{r}");
    }

    for code in [503_u16, 429_u16] {
        status.store(code, std::sync::atomic::Ordering::SeqCst);
        let (st, page) = call(
            &app,
            "GET",
            "/v1/home/tag?labels=chill&limit=60&suggested=false",
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "pinakes {code}: {page}");
        let titles: Vec<&str> = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|it| it["title"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(
            titles,
            vec!["Glass River", "Slow Comet"],
            "pinakes {code}: {page}"
        );
        assert_eq!(page["partial"], true, "pinakes {code}: {page}");
        assert!(page["error"].is_null(), "pinakes {code}: {page}");
    }

    // No local songs on #jazz: retains error-only response
    let (st, empty_err) = call(
        &app,
        "GET",
        "/v1/home/tag?labels=jazz&limit=60&suggested=false",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{empty_err}");
    assert!(empty_err["items"].as_array().unwrap().is_empty(), "{empty_err}");
    assert!(empty_err["error"].is_string(), "{empty_err}");
    assert_ne!(empty_err["partial"], true, "{empty_err}");

    // A listener never sees the owner's local #chill songs when Pinakes fails
    let l_key = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u";
    let axum::Json(listener_sec) = crate::accounts::ASKING
        .scope(crate::accounts::Who::Listener(l_key.into()), async {
            crate::home::tag_section(
                axum::extract::State(s.clone()),
                axum::extract::Query(crate::home::HomeQuery {
                    labels: Some("chill".into()),
                    limit: Some(60),
                    suggested: Some(false),
                    ..Default::default()
                }),
            )
            .await
            .unwrap()
        })
        .await;
    assert!(
        listener_sec.items.is_empty(),
        "listener must not see owner's local songs: {listener_sec:?}"
    );
    assert!(
        listener_sec.error.is_some(),
        "listener sees error: {listener_sec:?}"
    );
}

/// Only labels matching the search/tag page determine newest-first order: an unrelated later tag on
/// song B must not let B push newer `#chill` song A out of `limit=1`, for both pending and matched
/// songs.
#[tokio::test]
async fn own_tags_rank_by_searched_labels_only() {
    let _home_lock = HOME_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let song = |path: &str, title: &str, mbid: Option<pm_model::Mbid>| pm_model::Track {
        id: None,
        title: title.into(),
        artists: vec![pm_model::Artist {
            id: None,
            name: "Aurora Field".into(),
            mbid: None,
        }],
        album: None,
        track_no: None,
        disc_no: None,
        duration_ms: Some(5_000),
        file: pm_model::AudioFile {
            path: dir.path().join(path),
            size_bytes: 1,
            mtime_unix: 0,
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(5_000),
        },
        recording_mbid: mbid,
        isrc: None,
        acoustid: None,
        canonical: mbid.map(|mbid| {
            (
                pm_model::MusicUri::Recording { mbid },
                pm_model::Confidence::TaggedMbid,
            )
        }),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec![],
    };
    let mbid_a = pm_model::Mbid::parse("0a8e8d55-4b83-4f8a-9732-fbb5ded9f344").unwrap();
    let mbid_c = pm_model::Mbid::parse("1b9f9e66-5c94-4f9b-a843-0cc6efe0a455").unwrap();
    let mbid_d = pm_model::Mbid::parse("2c0a0f77-6d05-40ac-b954-1dd7f0f1b566").unwrap();
    let (pending_b, matched_a, matched_c, matched_d) = {
        let lib = s.library.lock().unwrap();
        (
            lib.upsert_track(&song("b.flac", "Pending B", None)).unwrap().0,
            lib.upsert_track(&song("a.flac", "Matched A", Some(mbid_a)))
                .unwrap()
                .0,
            lib.upsert_track(&song("c.flac", "Matched C", Some(mbid_c)))
                .unwrap()
                .0,
            lib.upsert_track(&song("d.flac", "Matched D", Some(mbid_d)))
                .unwrap()
                .0,
        )
    };
    let app = router(s.clone());
    let put_tag = |id: i64, label: &str| {
        let app = app.clone();
        let body = serde_json::json!({ "track_id": id, "label": label });
        async move {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            let (st, r) = call(&app, "PUT", "/v1/tags", Some(body)).await;
            assert_eq!(st, StatusCode::OK, "{r}");
        }
    };
    let lib_hits = |uri: &str| {
        let app = app.clone();
        let uri = uri.to_string();
        async move {
            let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let resp = app.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let text =
                String::from_utf8(resp.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
            let lib_line = text
                .lines()
                .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
                .find(|v| v["source"] == "library")
                .unwrap_or_else(|| panic!("no library line in {text}"));
            lib_line["hits"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|h| h["track_id"].as_i64())
                .collect::<Vec<i64>>()
        }
    };
    let home_ids = |uri: &str| {
        let app = app.clone();
        let uri = uri.to_string();
        async move {
            let (st, sec) = call(&app, "GET", &uri, None).await;
            assert_eq!(st, StatusCode::OK, "{sec}");
            sec["items"]
                .as_array()
                .unwrap_or(&Vec::new())
                .iter()
                .map(|it| it["plays_from"]["id"].as_str().unwrap().parse().unwrap())
                .collect::<Vec<i64>>()
        }
    };

    // 1. Review scenario: pending B tagged #chill, matched A tagged #chill later, pending B tagged #night last
    put_tag(pending_b, "chill").await;
    put_tag(matched_a, "chill").await;
    put_tag(pending_b, "night").await;
    s.notify_library();

    assert_eq!(
        lib_hits("/v1/search?q=%23chill&in=library&limit=1").await,
        vec![matched_a],
        "A has the newest #chill tag and must win limit=1 over B's later unrelated #night tag"
    );
    s.notify_library();
    assert_eq!(
        lib_hits("/v1/search?q=%23chill&in=library").await,
        vec![matched_a, pending_b],
        "A must rank ahead of B in #chill search"
    );
    assert_eq!(
        home_ids("/v1/home/tag?labels=chill&limit=1").await,
        vec![matched_a],
        "A must win limit=1 on #chill tag page over B's later unrelated #night tag"
    );
    assert_eq!(
        home_ids("/v1/home/tag?labels=chill&limit=60").await,
        vec![matched_a, pending_b],
        "A must rank ahead of B on #chill tag page"
    );

    // 2. Same check for matched songs: C tagged #chill, D tagged #chill later, C tagged #night last
    put_tag(matched_c, "chill").await;
    put_tag(matched_d, "chill").await;
    put_tag(matched_c, "night").await;
    s.notify_library();

    assert_eq!(
        home_ids("/v1/home/tag?labels=chill&limit=1").await,
        vec![matched_d],
        "D has the newest #chill tag and must win limit=1 on tag page over matched C's later #night tag"
    );
    assert_eq!(
        lib_hits("/v1/search?q=%23chill&in=library&limit=1").await,
        vec![matched_d],
        "D must win limit=1 in #chill search over matched C's later #night tag"
    );
    assert_eq!(
        home_ids("/v1/home/tag?labels=night&limit=1").await,
        vec![matched_c],
        "C has the newest #night tag and must win #night"
    );
}

/// A song tagged `#chill` while unmatched, then matched and tagged `#night` before `promote_pending`
/// runs, still appears on `/v1/home/tag?labels=chill,night` and in `#chill #night` library search,
/// ranked by its newest searched label.
#[tokio::test]
async fn own_tags_merge_pending_and_matched_labels_by_track_id() {
    let _home_lock = HOME_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let song = |path: &str, title: &str, mbid: Option<pm_model::Mbid>| pm_model::Track {
        id: None,
        title: title.into(),
        artists: vec![pm_model::Artist {
            id: None,
            name: "Aurora Field".into(),
            mbid: None,
        }],
        album: None,
        track_no: None,
        disc_no: None,
        duration_ms: Some(5_000),
        file: pm_model::AudioFile {
            path: dir.path().join(path),
            size_bytes: 1,
            mtime_unix: 0,
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(5_000),
        },
        recording_mbid: mbid,
        isrc: None,
        acoustid: None,
        canonical: mbid.map(|mbid| {
            (
                pm_model::MusicUri::Recording { mbid },
                pm_model::Confidence::TaggedMbid,
            )
        }),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec![],
    };
    let mbid_split = pm_model::Mbid::parse("3d1b1088-7e16-41bd-c065-2ee80102c677").unwrap();
    let mbid_other = pm_model::Mbid::parse("4e2c2199-8f27-42ce-d176-3ff91213d788").unwrap();
    let (split_id, other_id) = {
        let lib = s.library.lock().unwrap();
        (
            lib.upsert_track(&song("split.flac", "Split Song", None))
                .unwrap()
                .0,
            lib.upsert_track(&song("other.flac", "Other Song", Some(mbid_other)))
                .unwrap()
                .0,
        )
    };
    let app = router(s.clone());
    let put_tag = |id: i64, label: &str| {
        let app = app.clone();
        let body = serde_json::json!({ "track_id": id, "label": label });
        async move {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            let (st, r) = call(&app, "PUT", "/v1/tags", Some(body)).await;
            assert_eq!(st, StatusCode::OK, "{r}");
        }
    };
    let lib_hits = |uri: &str| {
        let app = app.clone();
        let uri = uri.to_string();
        async move {
            let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let resp = app.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let text =
                String::from_utf8(resp.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
            let lib_line = text
                .lines()
                .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
                .find(|v| v["source"] == "library")
                .unwrap_or_else(|| panic!("no library line in {text}"));
            lib_line["hits"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|h| h["track_id"].as_i64())
                .collect::<Vec<i64>>()
        }
    };

    // 1. Tag split_id #chill while unmatched (stored in pending tags).
    put_tag(split_id, "chill").await;

    // 2. Match split_id in the library without calling promote_pending.
    {
        let lib = s.library.lock().unwrap();
        let upserted = lib
            .upsert_track(&song("split.flac", "Split Song", Some(mbid_split)))
            .unwrap()
            .0;
        assert_eq!(upserted, split_id);
    }

    // 3. Tag other_id #chill and #night, then split_id #night (stored in list_tags), then other_id #unrelated.
    put_tag(other_id, "chill").await;
    put_tag(other_id, "night").await;
    put_tag(split_id, "night").await;
    put_tag(other_id, "unrelated").await;
    s.notify_library();

    let (st, page) = call(&app, "GET", "/v1/home/tag?labels=chill,night&limit=60", None).await;
    assert_eq!(st, StatusCode::OK, "{page}");
    let page_ids: Vec<i64> = page["items"]
        .as_array()
        .unwrap_or(&Vec::new())
        .iter()
        .map(|it| it["plays_from"]["id"].as_str().unwrap().parse().unwrap())
        .collect();
    assert_eq!(
        page_ids,
        vec![split_id, other_id],
        "split pending+matched song must appear first on /tag/chill,night: {page}"
    );
    let split_tags: Vec<&str> = page["items"][0]["tags"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        split_tags.contains(&"chill") && split_tags.contains(&"night"),
        "merged DiscoverItem tags must include both pending and matched labels: {page}"
    );

    assert_eq!(
        lib_hits("/v1/search?q=%23chill+%23night&in=library&limit=1").await,
        vec![split_id],
        "split pending+matched song must win limit=1 in #chill #night library search"
    );
    s.notify_library();
    assert_eq!(
        lib_hits("/v1/search?q=%23chill+%23night&in=library").await,
        vec![split_id, other_id],
        "split pending+matched song must appear ahead of other_id in #chill #night library search"
    );
}

#[tokio::test]
async fn own_tags_on_streaming_songs_and_listeners_show_on_tag_page() {
    use axum::routing::get;

    let _home_lock = HOME_TEST_LOCK.lock().await;
    crate::home::invalidate_all();

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    let lib_mbid = pm_model::Mbid::parse("11111111-2222-3333-4444-555555555555").unwrap();
    let lib_tid = {
        let lib = s.library.lock().unwrap();
        let t = pm_model::Track {
            id: None,
            title: "Library Echo".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Echo Artist".into(),
                mbid: None,
            }],
            album: None,
            track_no: None,
            disc_no: None,
            duration_ms: Some(180_000),
            file: pm_model::AudioFile {
                path: dir.path().join("echo.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(180_000),
            },
            recording_mbid: Some(lib_mbid),
            isrc: None,
            acoustid: None,
            canonical: Some((
                pm_model::MusicUri::Recording { mbid: lib_mbid },
                pm_model::Confidence::TaggedMbid,
            )),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        lib.upsert_track(&t).unwrap().0
    };

    let tidal_uri = "https://tidal.com/browse/track/50850120";
    let qobuz_uri = "https://open.qobuz.com/track/998877";
    {
        let lib = s.library.lock().unwrap();
        crate::song_identity::save_link_identity(
            &lib,
            tidal_uri,
            None,
            None,
            Some(&crate::song_identity::CachedLinkMeta {
                title: Some("Midnight Signal".into()),
                artist: Some("Wave Runner".into()),
                album: Some("Signal EP".into()),
                album_id: None,
                image: Some("https://img.example/tidal.jpg".into()),
                duration_ms: Some(215_000),
            }),
        );
        crate::song_identity::save_link_identity(
            &lib,
            qobuz_uri,
            None,
            None,
            Some(&crate::song_identity::CachedLinkMeta {
                title: Some("Qobuz Drift".into()),
                artist: Some("Deep Field".into()),
                album: None,
                album_id: None,
                image: None,
                duration_ms: Some(190_000),
            }),
        );
    }

    let listener_a = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    let listener_b = "obepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
    let now = pm_library::db::now_unix();
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({
                "people": [
                    {"key": listener_a, "access": "music", "music_enabled": true, "added_at": 1},
                    {"key": listener_b, "access": "music", "music_enabled": true, "added_at": 2}
                ]
            })
            .to_string(),
        )
        .unwrap();
        let lib_rec_uri = format!("https://musicbrainz.org/recording/{lib_mbid}");
        lib.set_setting(
            &format!("person.{listener_a}.tags"),
            &serde_json::json!({
                "items": [
                    {"id": "la1", "uri": lib_rec_uri, "label": "chill", "created_at": now - 10, "pending": false},
                    {"id": "la2", "uri": qobuz_uri, "label": "chill", "created_at": now, "pending": false}
                ],
                "pending_deletes": [],
                "not_music": [],
                "skipped_posts": {},
                "rechecked_collections": true,
                "rechecked_skipped": true,
                "read_at": now,
                "unread": false
            })
            .to_string(),
        )
        .unwrap();
        lib.set_setting(
            &format!("person.{listener_b}.tags"),
            &serde_json::json!({
                "items": [],
                "pending_deletes": [],
                "not_music": [],
                "skipped_posts": {},
                "rechecked_collections": true,
                "rechecked_skipped": true,
                "read_at": now,
                "unread": false
            })
            .to_string(),
        )
        .unwrap();
    }
    let l_a_tok = crate::accounts::mint(&s, listener_a).unwrap();
    let l_b_tok = crate::accounts::mint(&s, listener_b).unwrap();

    let app = router(s.clone());

    // 1. Empty tag page wording: singular for 1 tag, plural for 2+ tags (when contactless fallback has Pinakes or suggested)
    let (st, single_empty, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{single_empty}");
    assert_eq!(
        single_empty["note"], "Nothing is tagged #chill yet.",
        "{single_empty}"
    );
    let (st, multi_empty, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill,night&limit=60",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{multi_empty}");
    assert_eq!(
        multi_empty["note"], "Nothing carries all of these tags yet.",
        "{multi_empty}"
    );

    // 2. Owner tags a non-library TIDAL song: shows immediately on /v1/home/tag without Pinakes
    let (st, r, _) = send_as(
        &app,
        "PUT",
        "/v1/tags",
        Some("s3cret"),
        &[],
        Some(serde_json::json!({ "uri": tidal_uri, "label": "chill" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    let (st, r, _) = send_as(
        &app,
        "PUT",
        "/v1/tags",
        Some("s3cret"),
        &[],
        Some(serde_json::json!({ "uri": tidal_uri, "label": "night" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");

    let (st, owner_pg, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{owner_pg}");
    assert_eq!(owner_pg["items"].as_array().unwrap().len(), 1, "{owner_pg}");
    assert_eq!(
        owner_pg["items"][0]["uri"], "https://tidal.com/track/50850120",
        "{owner_pg}"
    );
    assert_eq!(owner_pg["items"][0]["title"], "Midnight Signal", "{owner_pg}");
    assert_eq!(owner_pg["items"][0]["artist"], "Wave Runner", "{owner_pg}");
    assert_eq!(
        owner_pg["items"][0]["playable"], "tidal:track:50850120",
        "{owner_pg}"
    );
    assert_eq!(
        owner_pg["items"][0]["tags"],
        serde_json::json!(["night", "chill"]),
        "{owner_pg}"
    );

    // 3. Listener A sees their own tagged Qobuz song + library song (newest first), isolated from Owner and Listener B
    let (st, la_pg, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some(&l_a_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{la_pg}");
    let la_items = la_pg["items"].as_array().unwrap();
    assert_eq!(
        la_items.len(),
        2,
        "listener A must see Qobuz + library song: {la_pg}"
    );
    assert_eq!(la_items[0]["uri"], qobuz_uri, "{la_pg}");
    assert_eq!(la_items[0]["title"], "Qobuz Drift", "{la_pg}");
    assert_eq!(la_items[0]["playable"], "qobuz:track:998877", "{la_pg}");
    assert_eq!(
        la_items[1]["in_library"]["id"], lib_tid,
        "listener A's tagged recording MBID matches library track: {la_pg}"
    );

    let (st, lb_pg, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some(&l_b_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{lb_pg}");
    assert!(
        lb_pg["items"].as_array().unwrap().is_empty(),
        "listener B must not see owner or listener A tags: {lb_pg}"
    );

    // 4. Pinakes row replacing owner's own row merges own tags (including extra/pending labels)
    // and moves non-library own-tagged Pinakes rows ahead of Pinakes-only rows (newest-tagged first).
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mock = Router::new().route(
        "/v1/search",
        get(move || async move {
            Json(serde_json::json!({
                "items": [
                    {
                        "id": "p-stranger",
                        "uri": "https://musicbrainz.org/recording/33333333-3333-4444-5555-666666666666",
                        "status": "ok",
                        "type": "MusicRecording",
                        "name": "Stranger Song"
                    },
                    {
                        "id": "p1",
                        "uri": "https://musicbrainz.org/recording/22222222-2222-3333-4444-555555555555",
                        "status": "ok",
                        "type": "MusicRecording",
                        "name": "Pending Track",
                        "also_on": [{"site": "TIDAL", "uri": "https://tidal.com/browse/track/777", "label": "tagged"}]
                    },
                    {
                        "id": "p2",
                        "uri": "https://tidal.com/browse/track/50850120",
                        "status": "ok",
                        "type": "MusicRecording",
                        "name": "Midnight Signal"
                    }
                ],
                "facets": { "tags": [] }
            }))
        }),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir2 = tempfile::tempdir().unwrap();
    let pubky2 = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s2 = state_with(dir2.path(), Some("s3cret"), pubky2).await;
    s2.set_contact("test@example.org").unwrap();
    let unmatched_tid = {
        let lib = s2.library.lock().unwrap();
        let mut t = pm_model::Track {
            id: None,
            title: "Pending Track".into(),
            artists: vec![],
            album: None,
            track_no: None,
            disc_no: None,
            duration_ms: Some(100_000),
            file: pm_model::AudioFile {
                path: dir2.path().join("pending.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(100_000),
            },
            recording_mbid: None,
            isrc: None,
            acoustid: None,
            canonical: None,
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        t.canonical = Some((
            pm_model::MusicUri::Recording {
                mbid: pm_model::Mbid::parse("22222222-2222-3333-4444-555555555555").unwrap(),
            },
            pm_model::Confidence::TaggedMbid,
        ));
        t.recording_mbid = Some(pm_model::Mbid::parse("22222222-2222-3333-4444-555555555555").unwrap());
        lib.upsert_track(&t).unwrap().0
    };
    {
        let lib = s2.library.lock().unwrap();
        // Store a pending tag alongside a published canonical tag before promote_pending runs
        lib.set_setting(
            "tags.pending",
            &serde_json::json!({
                unmatched_tid.to_string(): [["pendingtag", now]]
            })
            .to_string(),
        )
        .unwrap();
    }
    let app2 = router(s2.clone());
    for body in [
        serde_json::json!({ "track_id": unmatched_tid, "label": "chill" }),
        serde_json::json!({ "uri": tidal_uri, "label": "chill" }),
        serde_json::json!({ "uri": tidal_uri, "label": "night" }),
    ] {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let (st, r, _) = send_as(&app2, "PUT", "/v1/tags", Some("s3cret"), &[], Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{r}");
    }
    crate::home::invalidate_all();

    let (st, merged_pg, _) = send_as(
        &app2,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{merged_pg}");
    let items = merged_pg["items"].as_array().unwrap();
    assert_eq!(
        items.len(),
        3,
        "no duplicates when Pinakes also returns own items: {merged_pg}"
    );
    assert_eq!(
        items[0]["pinakes_id"], "p2",
        "newest own-tagged streaming item leads Pinakes-only row: {merged_pg}"
    );
    assert_eq!(items[1]["pinakes_id"], "p1", "{merged_pg}");
    assert_eq!(items[2]["pinakes_id"], "p-stranger", "{merged_pg}");
    let p1 = &items[1];
    let p1_tags: Vec<&str> = p1["tags"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        p1_tags.contains(&"chill") && p1_tags.contains(&"pendingtag"),
        "Pinakes row must merge own pendingtag alongside chill: {p1}"
    );
    let p2 = &items[0];
    assert_eq!(p2["tags"], serde_json::json!(["night", "chill"]), "{p2}");

    // 5. Removing a listener tag via DELETE /v1/tags invalidates cached /v1/home/tag immediately
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting("pubky.home", "https://example.invalid").unwrap();
    }
    let (st, del_r, _) = send_as(
        &app,
        "DELETE",
        "/v1/tags?uri=https%3A%2F%2Fopen.qobuz.com%2Ftrack%2F998877&label=chill",
        Some(&l_a_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_r}");
    let (st, la_after, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some(&l_a_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{la_after}");
    let la_after_items = la_after["items"].as_array().unwrap();
    assert!(
        la_after_items.iter().all(|it| it["uri"] != qobuz_uri),
        "removed listener tag must vanish from cached /v1/home/tag at once: {la_after}"
    );

    // 6. Real PUT /v1/tags resolves meta.of.link even when isrc.of.<svc>.<id> was already cached,
    //    local_cached_describe_for reads per-owner describe2.owner.*, and untitled own-tagged links stay visible;
    //    also contactless listener with suggested_tags disabled gets OWNER_MUST_SET_CONTACT.
    {
        let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
        let t_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let t_port = t_listener.local_addr().unwrap().port();
        let t_base = format!("http://127.0.0.1:{t_port}");
        let t_mock = Router::new().route(
            "/tracks/{id}",
            get(|Path(id): Path<String>| async move {
                let (title, isrc) = match id.as_str() {
                    "909" => ("Detail After ISRC", Some("USRC00001234")),
                    "910" => ("Owner Described Song", None),
                    _ => ("Other", None),
                };
                Json(serde_json::json!({
                    "data": {
                        "id": id,
                        "type": "tracks",
                        "attributes": { "title": title, "isrc": isrc, "duration": "PT3M25S" },
                        "albumTitle": "Detail Album",
                        "cover": "1111-1111"
                    },
                    "id": id.parse::<u64>().unwrap_or(1),
                    "title": title,
                    "duration": 205,
                    "isrc": isrc,
                    "streamReady": true,
                    "album": { "id": 11, "title": "Detail Album", "cover": "1111-1111" },
                    "artists": [{ "id": 1, "name": "Detail Artist" }]
                }))
            }),
        );
        tokio::spawn(async move { axum::serve(t_listener, t_mock).await.unwrap() });

        let dir3 = tempfile::tempdir().unwrap();
        let s3 = state(dir3.path(), Some("s3cret")).await;
        {
            let mut ep = s3.tidal.write().unwrap();
            ep.api_base = t_base.clone();
            ep.auth_base = t_base;
            ep.creds = crate::tidal::TidalCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
                scopes: String::new(),
            };
        }
        {
            let lib = s3.library.lock().unwrap();
            lib.set_setting(
                "tidal.user",
                r#"{"access_token": "tt", "expires_at": 4000000000, "country": "DE", "user_id": "77"}"#,
            )
            .unwrap();
            // Simulate item::service_isrc having cached only ISRC without meta.of.link.*
            lib.set_setting("isrc.of.tidal.909", "USRC00001234").unwrap();
            // Simulate discover::describe having cached a per-owner TIDAL track without meta.of.link.*
            let acct = crate::tidal::account_tag(&lib, &crate::accounts::Who::Owner).unwrap();
            lib.set_setting(
                &format!("describe2.owner.tidal.{acct}.https://tidal.com/track/910"),
                &serde_json::json!([
                    pm_library::db::now_unix(),
                    { "uri": "https://tidal.com/track/910", "title": "Owner Described Song", "artist": "Owner Desc Artist", "kind": "track", "also_on": [] }
                ])
                .to_string(),
            )
            .unwrap();
            lib.add_tag("d1", "https://tidal.com/track/910", "focus", 10)
                .unwrap();
            // Untitled uncached streaming track (not dropped)
            lib.add_tag("d2", "https://open.spotify.com/track/911", "focus", 20)
                .unwrap();
            lib.set_setting(
                "people",
                &serde_json::json!({
                    "people": [{"key": listener_a, "access": "music", "music_enabled": true, "added_at": 1}]
                })
                .to_string(),
            )
            .unwrap();
        }
        let app3 = router(s3.clone());
        let l3_tok = crate::accounts::mint(&s3, listener_a).unwrap();

        let (st, r, _) = send_as(
            &app3,
            "PUT",
            "/v1/tags",
            Some("s3cret"),
            &[],
            Some(serde_json::json!({ "uri": "https://tidal.com/track/909", "label": "focus" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{r}");

        crate::home::invalidate_all();
        let (st, focus_pg, _) = send_as(
            &app3,
            "GET",
            "/v1/home/tag?labels=focus&limit=60",
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{focus_pg}");
        let f_items = focus_pg["items"].as_array().unwrap();
        assert_eq!(
            f_items.len(),
            3,
            "909 + 911 (untitled) + 910 (per-owner describe): {focus_pg}"
        );
        assert_eq!(
            f_items[0]["uri"], "https://musicbrainz.org/isrc/USRC00001234",
            "{focus_pg}"
        );
        assert_eq!(f_items[0]["title"], "Detail After ISRC", "{focus_pg}");
        assert_eq!(f_items[0]["playable"], "tidal:track:909", "{focus_pg}");
        assert_eq!(f_items[0]["plays_from"]["service"], "tidal", "{focus_pg}");
        assert_eq!(
            f_items[0]["sources"][0]["stream_uri"], "tidal:track:909",
            "{focus_pg}"
        );
        let (st_play, play_plan_res, _) = send_as(
            &app3,
            "GET",
            "/v1/discover/play?uri=https%3A%2F%2Fmusicbrainz.org%2Fisrc%2FUSRC00001234",
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st_play, StatusCode::OK, "{play_plan_res}");
        assert_eq!(play_plan_res["plays_from"]["service"], "tidal", "{play_plan_res}");
        assert_eq!(
            play_plan_res["items"][0]["uri"], "tidal:track:909",
            "{play_plan_res}"
        );
        let s910 = f_items
            .iter()
            .find(|it| it["uri"] == "https://tidal.com/track/910")
            .unwrap();
        assert_eq!(s910["title"], "Owner Described Song", "{focus_pg}");

        // Listener tag on ISRC URL without isrc.of.link.* deduplicates cleanly against Pinakes TIDAL card
        let p_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p_port = p_listener.local_addr().unwrap().port();
        let p_mock = Router::new().route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({
                    "items": [{
                        "id": "p-909",
                        "uri": "https://tidal.com/track/909",
                        "status": "ok",
                        "type": "MusicRecording",
                        "name": "Detail After ISRC"
                    }],
                    "facets": { "tags": [] }
                }))
            }),
        );
        tokio::spawn(async move { axum::serve(p_listener, p_mock).await.unwrap() });
        let dir4 = tempfile::tempdir().unwrap();
        let pubky4 = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{p_port}"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s4 = state_with(dir4.path(), Some("s3cret"), pubky4).await;
        s4.set_contact("test@example.org").unwrap();
        {
            let lib = s4.library.lock().unwrap();
            lib.set_setting("isrc.of.tidal.909", "USRC00001234").unwrap();
            lib.set_setting(
                "people",
                &serde_json::json!({
                    "people": [{"key": listener_a, "access": "music", "music_enabled": true, "added_at": 1}]
                })
                .to_string(),
            )
            .unwrap();
            let now4 = pm_library::db::now_unix();
            lib.set_setting(
                &format!("person.{listener_a}.tags"),
                &serde_json::json!({
                    "items": [{"id": "li1", "uri": "https://musicbrainz.org/isrc/USRC00001234", "label": "focus", "created_at": now4, "pending": false}],
                    "pending_deletes": [],
                    "not_music": [],
                    "skipped_posts": {},
                    "rechecked_collections": true,
                    "rechecked_skipped": true,
                    "read_at": now4,
                    "unread": false
                })
                .to_string(),
            )
            .unwrap();
        }
        let app4 = router(s4.clone());
        let l4_tok = crate::accounts::mint(&s4, listener_a).unwrap();
        crate::home::invalidate_all();
        let (st4, dedup_pg, _) = send_as(
            &app4,
            "GET",
            "/v1/home/tag?labels=focus&limit=60",
            Some(&l4_tok),
            &[],
            None,
        )
        .await;
        assert_eq!(st4, StatusCode::OK, "{dedup_pg}");
        assert_eq!(
            dedup_pg["items"].as_array().unwrap().len(),
            1,
            "ISRC tag must deduplicate against Pinakes TIDAL card via https://musicbrainz.org/isrc/: {dedup_pg}"
        );
        assert_eq!(
            dedup_pg["items"][0]["tags"],
            serde_json::json!(["focus"]),
            "{dedup_pg}"
        );

        let (st, _, _) = send_as(
            &app3,
            "PUT",
            "/v1/node/settings",
            Some("s3cret"),
            &[],
            Some(serde_json::json!({ "suggested_tags": false })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, l_contact, _) = send_as(
            &app3,
            "GET",
            "/v1/home/tag?labels=focus&limit=60",
            Some(&l3_tok),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{l_contact}");
        assert_eq!(
            l_contact["note"],
            crate::profiles::OWNER_MUST_SET_CONTACT,
            "{l_contact}"
        );

        // 7. Two tags on equivalent URIs (TIDAL link + ISRC link) combine for multi-tag lookup,
        //    bare Pinakes ISRC card keeps own cached playable/sources, and ambiguous recording ISRC is skipped.
        let bare_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bare_port = bare_listener.local_addr().unwrap().port();
        let bare_mock = Router::new().route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({
                    "items": [{
                        "id": "p-bare",
                        "uri": "https://musicbrainz.org/isrc/USRC00001234",
                        "status": "ok",
                        "type": "MusicRecording"
                    }],
                    "facets": { "tags": [] }
                }))
            }),
        );
        tokio::spawn(async move { axum::serve(bare_listener, bare_mock).await.unwrap() });
        let dir5 = tempfile::tempdir().unwrap();
        let pubky5 = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{bare_port}"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s5 = state_with(dir5.path(), Some("s3cret"), pubky5).await;
        s5.set_contact("test@example.org").unwrap();
        {
            let mut ep = s5.tidal.write().unwrap();
            ep.creds = crate::tidal::TidalCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
                scopes: String::new(),
            };
        }
        {
            let lib = s5.library.lock().unwrap();
            lib.set_setting(
                "tidal.user",
                r#"{"access_token": "tt", "expires_at": 4000000000, "country": "DE", "user_id": "77"}"#,
            )
            .unwrap();
            crate::song_identity::save_link_identity(
                &lib,
                "https://tidal.com/track/909",
                Some("USRC00001234"),
                None,
                Some(&crate::song_identity::CachedLinkMeta {
                    title: Some("Detail After ISRC".into()),
                    artist: Some("Detail Artist".into()),
                    album: None,
                    album_id: None,
                    image: None,
                    duration_ms: Some(205_000),
                }),
            );
            lib.add_tag("m1", "https://tidal.com/track/909", "chill", 10)
                .unwrap();
            lib.add_tag("m2", "https://musicbrainz.org/isrc/USRC00001234", "night", 20)
                .unwrap();
            // Multi-recording ISRC must NOT leak into cached_service_urls_for(recording/...)
            let ambig_mbid = "44444444-4444-4444-4444-444444444444";
            crate::song_identity::save_recording_isrcs(&lib, ambig_mbid, &["USRC99998888".into()]);
            crate::song_identity::save_isrc_recordings(
                &lib,
                "USRC99998888",
                &[ambig_mbid.into(), "55555555-5555-5555-5555-555555555555".into()],
            );
            lib.set_setting("isrc.of.tidal.9999", "USRC99998888").unwrap();
            assert!(
                crate::song_identity::cached_service_urls_for(
                    &lib,
                    &format!("https://musicbrainz.org/recording/{ambig_mbid}"),
                )
                .is_empty(),
                "multi-recording ISRC must not attach service links to single recording"
            );
        }
        let app5 = router(s5.clone());
        crate::home::invalidate_all();
        let (st5, both_pg, _) = send_as(
            &app5,
            "GET",
            "/v1/home/tag?labels=chill,night&limit=60",
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st5, StatusCode::OK, "{both_pg}");
        let b_items = both_pg["items"].as_array().unwrap();
        assert_eq!(b_items.len(), 1, "{both_pg}");
        assert_eq!(b_items[0]["pinakes_id"], "p-bare", "{both_pg}");
        assert_eq!(b_items[0]["title"], "Detail After ISRC", "{both_pg}");
        assert_eq!(b_items[0]["playable"], "tidal:track:909", "{both_pg}");
        assert_eq!(b_items[0]["plays_from"]["service"], "tidal", "{both_pg}");
        assert_eq!(
            b_items[0]["tags"],
            serde_json::json!(["night", "chill"]),
            "{both_pg}"
        );
    }
}

/// Owner, listener A, and listener B never see each other's personal or pending tags on
/// `/v1/home/tag`, including on repeated cached reads without invalidation.
#[tokio::test]
async fn tag_page_isolates_owner_pending_and_listener_personal_tags_across_cache() {
    let _home_lock = HOME_TEST_LOCK.lock().await;
    struct ClearHome;
    impl Drop for ClearHome {
        fn drop(&mut self) {
            crate::home::invalidate_all();
        }
    }
    let _clear_home = ClearHome;
    crate::home::invalidate_all();

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    let pending_tid = {
        let lib = s.library.lock().unwrap();
        let t = pm_model::Track {
            id: None,
            title: "Owner Unmatched Pending".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Local Only".into(),
                mbid: None,
            }],
            album: None,
            track_no: None,
            disc_no: None,
            duration_ms: Some(120_000),
            file: pm_model::AudioFile {
                path: dir.path().join("owner-pending.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(120_000),
            },
            recording_mbid: None,
            isrc: None,
            acoustid: None,
            canonical: None,
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        lib.upsert_track(&t).unwrap().0
    };

    let owner_stream = "https://tidal.com/track/70101";
    let listener_a_stream = "https://open.qobuz.com/track/70202";
    let listener_b_stream = "https://tidal.com/track/70303";
    let listener_a = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    let listener_b = "obepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
    let now = pm_library::db::now_unix();
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({
                "people": [
                    {"key": listener_a, "access": "music", "music_enabled": true, "added_at": 1},
                    {"key": listener_b, "access": "music", "music_enabled": true, "added_at": 2}
                ]
            })
            .to_string(),
        )
        .unwrap();
        lib.set_setting(
            &format!("person.{listener_a}.tags"),
            &serde_json::json!({
                "items": [
                    {"id": "la1", "uri": listener_a_stream, "label": "chill", "created_at": now, "pending": true}
                ],
                "pending_deletes": [],
                "not_music": [],
                "skipped_posts": {},
                "rechecked_collections": true,
                "rechecked_skipped": true,
                "read_at": now,
                "unread": false
            })
            .to_string(),
        )
        .unwrap();
        lib.set_setting(
            &format!("person.{listener_b}.tags"),
            &serde_json::json!({
                "items": [
                    {"id": "lb1", "uri": listener_b_stream, "label": "chill", "created_at": now, "pending": false}
                ],
                "pending_deletes": [],
                "not_music": [],
                "skipped_posts": {},
                "rechecked_collections": true,
                "rechecked_skipped": true,
                "read_at": now,
                "unread": false
            })
            .to_string(),
        )
        .unwrap();
    }

    let app = router(s.clone());
    for body in [
        serde_json::json!({ "track_id": pending_tid, "label": "chill" }),
        serde_json::json!({ "uri": owner_stream, "label": "chill" }),
    ] {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let (st, r, _) = send_as(&app, "PUT", "/v1/tags", Some("s3cret"), &[], Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{r}");
    }

    let l_a_tok = accounts::mint(&s, listener_a).unwrap();
    let l_b_tok = accounts::mint(&s, listener_b).unwrap();

    let assert_caller_sees =
        |pg: &serde_json::Value, expect_uris: &[&str], expect_tid: Option<i64>, label: &str| {
            let items = pg["items"].as_array().unwrap();
            let got_uris: Vec<String> = items
                .iter()
                .filter_map(|it| it["uri"].as_str().map(str::to_string))
                .collect();
            assert_eq!(
                items.len(),
                expect_uris.len() + usize::from(expect_tid.is_some()),
                "{label}: {pg}"
            );
            for u in expect_uris {
                assert!(got_uris.iter().any(|g| g == u), "{label} missing {u}: {pg}");
            }
            if let Some(tid) = expect_tid {
                assert!(
                    items
                        .iter()
                        .any(|it| it["in_library"]["id"].as_i64() == Some(tid)),
                    "{label} missing pending track {tid}: {pg}"
                );
            } else {
                assert!(
                    items
                        .iter()
                        .all(|it| it["in_library"]["id"].as_i64() != Some(pending_tid)),
                    "{label} leaked owner pending track {pending_tid}: {pg}"
                );
            }
            for forbidden in [owner_stream, listener_a_stream, listener_b_stream] {
                if !expect_uris.contains(&forbidden) {
                    assert!(
                        !got_uris.iter().any(|g| g == forbidden),
                        "{label} leaked {forbidden}: {pg}"
                    );
                }
            }
        };

    // 1. Cold reads populate each caller's /v1/home/tag cache bucket independently.
    let (st, o1, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{o1}");
    assert_caller_sees(&o1, &[owner_stream], Some(pending_tid), "owner cold");

    let (st, a1, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some(&l_a_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{a1}");
    assert_caller_sees(&a1, &[listener_a_stream], None, "listener A cold");

    let (st, b1, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some(&l_b_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b1}");
    assert_caller_sees(&b1, &[listener_b_stream], None, "listener B cold");

    // 2. Wipe underlying DB tag stores without invalidating the home cache: each caller must hit
    //    their own cached /v1/home/tag answer and never another caller's cached tags.
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting("tags.pending", "{}").unwrap();
        lib.remove_tag(owner_stream, "chill").unwrap();
        for key in [listener_a, listener_b] {
            lib.set_setting(
                &format!("person.{key}.tags"),
                &serde_json::json!({
                    "items": [],
                    "pending_deletes": [],
                    "not_music": [],
                    "skipped_posts": {},
                    "rechecked_collections": true,
                    "rechecked_skipped": true,
                    "read_at": now,
                    "unread": false
                })
                .to_string(),
            )
            .unwrap();
        }
    }

    let (st, o2, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{o2}");
    assert_caller_sees(&o2, &[owner_stream], Some(pending_tid), "owner cached");

    let (st, a2, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some(&l_a_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{a2}");
    assert_caller_sees(&a2, &[listener_a_stream], None, "listener A cached");

    let (st, b2, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some(&l_b_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b2}");
    assert_caller_sees(&b2, &[listener_b_stream], None, "listener B cached");
}

/// Own-tagged ISRC rows resolved inside `own_tagged` must honour the caller's saved `play_order`
/// (not `Who::Nobody` default order).
#[tokio::test]
async fn own_tagged_isrc_respects_caller_play_order() {
    let _home_lock = HOME_TEST_LOCK.lock().await;
    struct ClearHome;
    impl Drop for ClearHome {
        fn drop(&mut self) {
            crate::home::invalidate_all();
        }
    }
    let _clear_home = ClearHome;
    crate::home::invalidate_all();

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "tidal.user",
            r#"{"access_token": "tt", "expires_at": 4000000000, "country": "DE", "user_id": "77"}"#,
        )
        .unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(
            qobuz::STATE_KEY,
            r#"{"enabled": true, "quality": "max", "session": {"token": "tq", "hires": true}}"#,
        )
        .unwrap();
        lib.set_setting("me.prefs", r#"{"play_order": ["qobuz", "tidal"]}"#)
            .unwrap();
        let isrc = "USRC00008010";
        crate::song_identity::save_link_identity(
            &lib,
            "https://tidal.com/track/801",
            Some(isrc),
            None,
            Some(&crate::song_identity::CachedLinkMeta {
                title: Some("Preferred Order Song".into()),
                artist: Some("Order Artist".into()),
                album: None,
                album_id: None,
                image: None,
                duration_ms: Some(180_000),
            }),
        );
        crate::song_identity::save_link_identity(
            &lib,
            "https://open.qobuz.com/track/802",
            Some(isrc),
            None,
            Some(&crate::song_identity::CachedLinkMeta {
                title: Some("Preferred Order Song".into()),
                artist: Some("Order Artist".into()),
                album: None,
                album_id: None,
                image: None,
                duration_ms: Some(180_000),
            }),
        );
        lib.add_tag("t1", &format!("https://musicbrainz.org/isrc/{isrc}"), "chill", 10)
            .unwrap();
    }

    let app = router(s);
    let (st, pg, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    let items = pg["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{pg}");
    assert_eq!(
        items[0]["plays_from"]["service"], "qobuz",
        "owner play_order (qobuz before tidal) must apply inside own_tagged: {pg}"
    );
}

/// On `/v1/home/tag`, failed placeholder naming lookups must run only once per request (after
/// `own_tagged`), not once before and once after.
#[tokio::test]
async fn tag_page_runs_name_placeholders_once_for_unresolved_rows() {
    use axum::routing::get;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let _home_lock = HOME_TEST_LOCK.lock().await;
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    struct ClearHome;
    impl Drop for ClearHome {
        fn drop(&mut self) {
            crate::home::invalidate_all();
        }
    }
    let _clear_home = ClearHome;
    crate::home::invalidate_all();

    let tidal_hits = Arc::new(AtomicUsize::new(0));
    let tidal_hits_srv = tidal_hits.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    let mock = Router::new()
        .route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({
                    "items": [
                        {
                            "id": "p-ph-1",
                            "uri": "https://tidal.com/track/90101",
                            "status": "ok",
                            "type": "MusicRecording"
                        },
                        {
                            "id": "p-ph-2",
                            "uri": "https://tidal.com/track/90102",
                            "status": "ok",
                            "type": "MusicRecording"
                        }
                    ],
                    "facets": { "tags": [] }
                }))
            }),
        )
        .route(
            "/tracks/{id}",
            get(move || {
                let tidal_hits_srv = tidal_hits_srv.clone();
                async move {
                    tidal_hits_srv.fetch_add(1, Ordering::SeqCst);
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: base.clone(),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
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
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "tidal.user",
            r#"{"access_token": "tt", "expires_at": 4000000000, "country": "DE", "user_id": "77"}"#,
        )
        .unwrap();
    }

    let app = router(s);
    let (st, pg, _) = send_as(
        &app,
        "GET",
        "/v1/home/tag?labels=chill&limit=60&suggested=false",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert_eq!(
        tidal_hits.load(Ordering::SeqCst),
        2,
        "each of the 2 unresolved placeholders must be looked up once, not twice"
    );
}

#[tokio::test]
async fn item_extras_resolves_shared_collection_authors_in_related() {
    let song_url = "https://tidal.com/track/534050211";
    let col_uri =
        "pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/0035WKVKQDHSM";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let named = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let named2 = named.clone();
    let mock = Router::new()
        .route(
            "/v1/info",
            get(|| async {
                Json(serde_json::json!({
                    "version": "test",
                    "api_shape": 2,
                    "limits": {"lookup": 500, "related": 12}
                }))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move || async move {
                Json(serde_json::json!({
                    "id": "track-card-1",
                    "uri": song_url,
                    "status": "ok",
                    "type": "MusicRecording",
                    "type_path": ["Thing", "CreativeWork", "MusicRecording"],
                    "name": "Example Track",
                    "artist": "Example Artist",
                    "site": "TIDAL",
                    "also_on": [],
                    "collections": 0,
                    "open_in": [],
                    "credits": []
                }))
            }),
        )
        .route(
            "/v1/search",
            get(
                move |axum::extract::Query(q): axum::extract::Query<
                    std::collections::HashMap<String, String>,
                >| async move {
                    assert_eq!(
                        q.get("related").map(String::as_str),
                        Some("track-card-1"),
                        "{q:?}"
                    );
                    Json(serde_json::json!({
                        "items": [{
                            "id": "col-card-1",
                            "uri": col_uri,
                            "status": "ok",
                            "type": "MusicPlaylist",
                            "type_path": ["Thing", "CreativeWork", "MusicPlaylist"],
                            "name": "Late Night Dub",
                            "image": "https://example.org/dub.jpg",
                            "site": "Pubky",
                            "also_on": [],
                            "collections": 1,
                            "open_in": [],
                            "credits": []
                        }],
                        "cursor": null,
                        "total": 1
                    }))
                },
            ),
        )
        .route(
            "/nexus/v0/stream/users/by_ids",
            post(move |Json(b): Json<serde_json::Value>| {
                named2.lock().unwrap().push(b.clone());
                async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap_or_default();
                    let list: Vec<_> = ids
                        .into_iter()
                        .filter(|id| id == "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy")
                        .map(|id| {
                            serde_json::json!({
                                "details": {"id": id, "name": "Ada", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })
                        })
                        .collect();
                    Json(list)
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky).await;
    s.set_contact("test@example.org").unwrap();
    s.set_test_owner(Some("ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"));
    let app = router(s);
    let id = discover::page_id(song_url);
    let (st, v) = call(&app, "GET", &format!("/v1/item/song/{id}/extras"), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let rel = v["related"].as_array().unwrap();
    assert_eq!(rel.len(), 1, "{v}");
    assert_eq!(rel[0]["kind"], "playlist", "{}", rel[0]);
    assert_eq!(rel[0]["title"], "Late Night Dub", "{}", rel[0]);
    assert_eq!(
        rel[0]["artist"], "Ada",
        "shared collection in related must resolve its creator via Nexus: {}",
        rel[0]
    );
    let named = named.lock().unwrap();
    assert!(!named.is_empty(), "Nexus was asked for the creator's name");
    assert!(
        named.iter().all(|b| b.get("viewer_id").is_none()),
        "the owner's key went to Nexus: {named:?}"
    );
}
