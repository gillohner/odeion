//! Playlist CRUD over the router: items by canonical URL and by tagged
//! library track, resolution back to tracks, play into a zone, local sync
//! bookkeeping (no homeserver here).

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use id3::TagLike;
use pm_api::{router, NodeSettings, NodeState};
use pm_audio::PipelineConfig;
use pm_library::Library;
use pm_zones::outputs::NullOutput;
use pm_zones::{OutputRegistry, ZoneId};
use std::sync::Arc;
use tower::ServiceExt;

const MB: &str = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
const MB2: &str = "833f00e1-781f-4edd-90e4-e52712618862";

fn write_wav(path: &std::path::Path, title: &str, mbid: Option<&str>) {
    let spec = hound::WavSpec {
        channels: 2,
        sample_rate: 44_100,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).unwrap();
    for i in 0..2205 {
        w.write_sample((i % 50) as i16).unwrap();
        w.write_sample(-((i % 50) as i16)).unwrap();
    }
    w.finalize().unwrap();
    let mut t = id3::Tag::new();
    t.set_title(title);
    t.set_artist("Tester");
    t.set_album("Lists");
    t.set_genre("Disco; Funk");
    if let Some(m) = mbid {
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Track Id".into(),
            value: m.into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Album Id".into(),
            value: MB2.into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Artist Id".into(),
            value: MB.into(),
        });
        t.add_frame(id3::frame::Picture {
            mime_type: "image/png".into(),
            picture_type: id3::frame::PictureType::CoverFront,
            description: String::new(),
            data: b"\x89PNG\r\n\x1a\n-not-really".to_vec(),
        });
    }
    t.write_to_path(path, id3::Version::Id3v24).unwrap();
}

async fn call(
    app: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .body(match body {
            Some(b) => Body::from(b.to_string()),
            None => Body::empty(),
        })
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json = if bytes.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, json)
}

#[tokio::test]
async fn playlist_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("tagged.wav"), "Tagged", Some(MB));
    write_wav(&music.join("untagged.wav"), "Untagged", None);
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs,
    );
    s.zones_for_all_outputs();
    let app = router(s.clone());

    let (st, _) = call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (_, found) = call(&app, "GET", "/v1/library/tracks?limit=10", None).await;
    let tracks = found["tracks"].as_array().unwrap();
    let tagged = tracks.iter().find(|t| t["title"] == "Tagged").unwrap()["id"]
        .as_i64()
        .unwrap();
    let untagged = tracks.iter().find(|t| t["title"] == "Untagged").unwrap()["id"]
        .as_i64()
        .unwrap();

    // The album got its cover from the tagged file's embedded picture. (The
    // untagged file has no release id, so it forms a second "Lists" album.)
    let (_, albums) = call(&app, "GET", "/v1/library/albums", None).await;
    let albums = albums.as_array().unwrap().clone();
    let album_id = albums.iter().find(|a| a["release_mbid"] == MB2).unwrap()["id"]
        .as_i64()
        .unwrap();
    let bare_album_id = albums.iter().find(|a| a["release_mbid"].is_null()).unwrap()["id"]
        .as_i64()
        .unwrap();
    let req = Request::builder()
        .uri(format!("/v1/library/albums/{album_id}/cover"))
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["content-type"], "image/png");
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&bytes[..], b"\x89PNG\r\n\x1a\n-not-really");
    let (st, _) = call(&app, "GET", "/v1/library/albums/999/cover", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Create from a raw canonical URL plus a tagged track.
    let (st, pl) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "  Late night ",
            "description": "quiet",
            "uris": [format!("https://musicbrainz.org/recording/{MB2}")],
            "track_ids": [tagged]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    assert_eq!(pl["summary"]["name"], "Late night");
    assert_eq!(pl["summary"]["visibility"], "private");
    assert_eq!(pl["summary"]["synced"], false);
    assert_eq!(pl["playlist"]["items"].as_array().unwrap().len(), 2);
    assert_eq!(
        pl["playlist"]["items"][1]["uri"],
        format!("https://musicbrainz.org/recording/{MB}")
    );
    // Item 0 is not in the library, item 1 resolves to the tagged track.
    assert!(pl["tracks"][0].is_null());
    assert_eq!(pl["tracks"][1]["id"], tagged);

    // An untagged track never enters social data: it stays in the playlist on this node only
    let (st, pl) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/items"),
        Some(serde_json::json!({"track_ids": [untagged]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    assert_eq!(
        pl["playlist"]["items"].as_array().unwrap().len(),
        2,
        "not in the synced items"
    );
    assert_eq!(pl["local_tracks"][0]["id"], untagged);
    assert_eq!(pl["summary"]["items"], 3);
    let (st, pl) = call(&app, "DELETE", &format!("/v1/playlists/{id}/local/0"), None).await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    assert!(pl.get("local_tracks").is_none(), "{pl}");
    // Bad URIs are rejected; `music:` especially.
    let (st, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/items"),
        Some(serde_json::json!({"uris": ["music:recording:x"]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Insert at the front, then remove it again.
    let (st, pl) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/items"),
        Some(serde_json::json!({"uris": ["https://open.spotify.com/track/2Foc5Q5nqNiosCNqttzHof"], "at": 0})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    assert_eq!(pl["playlist"]["items"].as_array().unwrap().len(), 3);
    assert!(pl["playlist"]["items"][0]["uri"]
        .as_str()
        .unwrap()
        .contains("spotify"));
    let (st, pl) = call(&app, "DELETE", &format!("/v1/playlists/{id}/items/0"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pl["playlist"]["items"].as_array().unwrap().len(), 2);

    // Rename keeps the id; the stored post is a valid v1 post envelope.
    let (st, pl) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}"),
        Some(serde_json::json!({"name": "Night"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pl["summary"]["id"], id);
    assert_eq!(pl["summary"]["name"], "Night");
    {
        let lib = s.library.lock().unwrap();
        let row = lib.get_music_post(&id).unwrap().unwrap();
        assert_eq!(row.kind, "pubky.music/playlist");
        let post: pubky_app_specs::PubkyAppPost = serde_json::from_str(&row.json).unwrap();
        let music = pm_pubky::MusicPost::from_post(post, Some(&id)).unwrap().unwrap();
        assert_eq!(music.as_playlist().unwrap().name, "Night");
        assert_eq!(lib.unsynced_music_posts().unwrap().len(), 1);
    }

    // Play into the zone: the tagged track queues, the other item is reported missing.
    let (st, played) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/play"),
        Some(serde_json::json!({"zone": "null-output"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{played}");
    assert_eq!(played["queued"], 1);
    assert_eq!(played["missing"].as_array().unwrap().len(), 1);
    let zone = s.zones.get(&ZoneId::new("null-output")).unwrap();
    let st = zone.wait_stopped().await;
    assert_eq!(st.error, None);

    // Listing, status, delete.
    let (_, list) = call(&app, "GET", "/v1/playlists", None).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    // The song that played is a listen (listen history is private by default). The zone's event
    // task writes it, which `wait_stopped` does not wait for: wait for the listen itself
    let mut h = serde_json::Value::Null;
    for _ in 0..500 {
        h = call(&app, "GET", "/v1/me/listens", None).await.1;
        if h["listens"][0]["id"].is_string() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(h["listens"][0]["visibility"], "private", "{h}");
    let (st, status) = call(&app, "GET", "/v1/pubky", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(status["user"].is_null());
    // The playlist and the listen
    assert_eq!(status["unsynced"], 2);
    let (st, _) = call(&app, "POST", "/v1/pubky/sync", None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
    let (st, _) = call(&app, "DELETE", &format!("/v1/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, _) = call(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (_, list) = call(&app, "GET", "/v1/playlists", None).await;
    assert!(list.as_array().unwrap().is_empty());

    // Bookmarks: a tagged track is bookmarked by id; an untagged one and an album
    // without a release id are kept on this node; the list joins back.
    let (st, tracks) = call(&app, "GET", "/v1/library/tracks?limit=50", None).await;
    assert_eq!(st, StatusCode::OK);
    let tracks = tracks["tracks"].as_array().unwrap().clone();
    let tagged = tracks
        .iter()
        .find(|t| t["canonical"].is_object() || t["canonical"].is_array())
        .unwrap_or(&tracks[0]);
    let tagged_id = tagged["id"].as_i64().unwrap();
    let untagged = tracks.iter().find(|t| t["canonical"].is_null());
    let (st, f) = call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"track_id": tagged_id})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{f}");
    assert_eq!(f["bookmarked"], true);
    // The deprecated name, for clients of /v1/favourites
    assert_eq!(f["favourite"], true);
    let uri = f["uri"].as_str().unwrap().to_string();
    assert!(uri.starts_with("https://musicbrainz.org/"), "{uri}");
    // A clear made offline before the heart was set doesn't undo it; a later one does
    let (st, f) = call(
        &app,
        "DELETE",
        &format!("/v1/favourites?track_id={tagged_id}&at=1000"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{f}");
    assert_eq!(f["favourite"], true, "an older clear is skipped");
    let (_, all) = call(&app, "GET", "/v1/favourites", None).await;
    assert!(all["uris"].as_array().unwrap().iter().any(|x| *x == uri.as_str()));
    let later = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 5;
    let (st, f) = call(
        &app,
        "DELETE",
        &format!("/v1/favourites?track_id={tagged_id}&at={later}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{f}");
    assert_eq!(f["favourite"], false);
    // A heart made offline keeps its time, so a clear from before it is skipped too
    let (st, f) = call(
        &app,
        "PUT",
        "/v1/favourites",
        Some(serde_json::json!({"track_id": tagged_id, "at": 2000})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{f}");
    assert_eq!(f["favourite"], true);
    let (_, f) = call(
        &app,
        "DELETE",
        &format!("/v1/favourites?track_id={tagged_id}&at=1500"),
        None,
    )
    .await;
    assert_eq!(f["favourite"], true);
    // Hearted at T0 (2000), cleared at T1.5 and hearted again at T2 (both now): a clear made
    // offline at T1 (3000) doesn't undo the T2 heart
    let (_, f) = call(
        &app,
        "DELETE",
        &format!("/v1/favourites?track_id={tagged_id}"),
        None,
    )
    .await;
    assert_eq!(f["favourite"], false);
    let (_, f) = call(
        &app,
        "PUT",
        "/v1/favourites",
        Some(serde_json::json!({"track_id": tagged_id})),
    )
    .await;
    assert_eq!(f["favourite"], true);
    let (st, f) = call(
        &app,
        "DELETE",
        &format!("/v1/favourites?track_id={tagged_id}&at=3000"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{f}");
    assert_eq!(f["favourite"], true, "the heart set again after the clear stays");
    if let Some(u) = untagged {
        let (st, e) = call(
            &app,
            "PUT",
            "/v1/bookmarks",
            Some(serde_json::json!({"track_id": u["id"]})),
        )
        .await;
        // Kept as a bookmark on this node only, never synced
        assert_eq!(st, StatusCode::OK, "{e}");
        assert_eq!(e["uri"], format!("track:{}", u["id"]));
        let (_, all) = call(&app, "GET", "/v1/bookmarks", None).await;
        assert!(
            all["uris"].as_array().unwrap().iter().any(|x| *x == e["uri"]),
            "{all}"
        );
        let (st, _) = call(
            &app,
            "DELETE",
            &format!("/v1/bookmarks?track_id={}", u["id"]),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    // An album without a release id is kept on this node, listed, and can be unhearted
    let (st, b) = call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"album_id": bare_album_id})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b}");
    assert_eq!(b["uri"], format!("album:{bare_album_id}"));
    let (_, all) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert!(
        all["albums"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == bare_album_id),
        "{all}"
    );
    let (st, _) = call(
        &app,
        "DELETE",
        &format!("/v1/bookmarks?album_id={bare_album_id}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, f) = call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"album_id": album_id})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{f}");
    assert_eq!(f["uri"], format!("https://musicbrainz.org/release/{MB2}"));
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"track_id": 999_999})),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = call(&app, "PUT", "/v1/bookmarks", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    // By canonical URL too, idempotent; an unknown URL lands in `other`.
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": uri})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(
            serde_json::json!({"uri": "https://musicbrainz.org/artist/833f00e1-781f-4edd-90e4-e52712618862"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, favs) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(favs["tracks"].as_array().unwrap().len(), 1, "{favs}");
    assert_eq!(favs["tracks"][0]["id"], tagged_id);
    assert_eq!(favs["other"].as_array().unwrap().len(), 1);
    assert_eq!(favs["albums"].as_array().unwrap().len(), 1);
    assert_eq!(favs["uris"].as_array().unwrap().len(), 3);
    let (st, home) = call(&app, "GET", "/v1/library/home", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(home["bookmarked_albums"].as_array().unwrap().len(), 1, "{home}");
    assert_eq!(home["favourite_albums"], home["bookmarked_albums"]);
    // The deprecated path answers the same
    let (st, old) = call(&app, "GET", "/v1/favourites", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(old, favs);
    // A Subsonic scrobble is a play in the history, under the client's name; the
    // recent/frequent album lists and now-playing answer from the same data.
    let (st, _) = call(
        &app,
        "GET",
        &format!("/rest/scrobble?id={tagged_id}&f=json&u=pubky&p=x&v=1.16.1&c=symfonium"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, hist) = call(&app, "GET", "/v1/library/history", None).await;
    assert_eq!(hist["plays"][0]["zone"], "subsonic:symfonium", "{hist}");
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getAlbumList2?type=frequent&f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert_eq!(
        sub["subsonic-response"]["albumList2"]["album"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "{sub}"
    );
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getAlbumList2?type=recent&f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert_eq!(
        sub["subsonic-response"]["albumList2"]["album"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getNowPlaying?f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert!(sub["subsonic-response"]["nowPlaying"]["entry"]
        .as_array()
        .unwrap()
        .is_empty());

    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getAlbumList2?type=starred&f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert_eq!(
        sub["subsonic-response"]["albumList2"]["album"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "starred albums list the hearted album"
    );

    // Un-heart by id through the query form.
    let (st, f) = call(
        &app,
        "DELETE",
        &format!("/v1/bookmarks?track_id={tagged_id}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{f}");
    assert_eq!(f["bookmarked"], false);
    let (_, favs) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert!(favs["tracks"].as_array().unwrap().is_empty());
    // Subsonic sees the same hearts.
    let (st, _) = call(
        &app,
        "GET",
        &format!("/rest/star?id={tagged_id}&f=json&u=pubky&p=x&v=1.16.1&c=t"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, sub) = call(
        &app,
        "GET",
        "/rest/getStarred2?f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sub["subsonic-response"]["starred2"]["song"][0]["id"],
        tagged_id.to_string(),
        "{sub}"
    );
    let (st, _) = call(
        &app,
        "GET",
        &format!("/rest/unstar?id={tagged_id}&f=json&u=pubky&p=x&v=1.16.1&c=t"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getStarred2?f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert!(sub["subsonic-response"]["starred2"]["song"]
        .as_array()
        .unwrap()
        .is_empty());

    // Tags: labels are normalized like pubky.app, idempotent per (uri, label),
    // refused for objects without a canonical identity or over-long labels.
    let (st, t) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": tagged_id, "label": " Disco "})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{t}");
    assert_eq!(t["label"], "disco");
    assert_eq!(t["tagged"], true);
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": tagged_id, "label": "disco"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": tagged_id, "label": "funk"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, e) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": tagged_id, "label": "x".repeat(40)})),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{e}");
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"track_id": tagged_id, "label": ""})),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    if let Some(u) = untagged {
        let (st, _) = call(
            &app,
            "PUT",
            "/v1/tags",
            Some(serde_json::json!({"track_id": u["id"], "label": "disco"})),
        )
        .await;
        // It waits for a match (STEWARD-UX-INSTANCES item 6)
        assert_eq!(st, StatusCode::OK);
    }
    let (st, mine) = call(&app, "GET", &format!("/v1/tags?track_id={tagged_id}"), None).await;
    assert_eq!(st, StatusCode::OK, "{mine}");
    assert_eq!(mine["uri"], uri);
    let labels: Vec<&str> = mine["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(labels.len(), 2);
    assert!(labels.contains(&"disco") && labels.contains(&"funk"));
    assert_eq!(mine["tags"][0]["synced"], false, "no homeserver in this test");
    let (st, all) = call(&app, "GET", "/v1/tags", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(all["tags"].as_array().unwrap().len(), 2);
    let (st, gone) = call(
        &app,
        "DELETE",
        &format!("/v1/tags?track_id={tagged_id}&label=Disco"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{gone}");
    assert_eq!(gone["tagged"], false);
    let (_, mine) = call(&app, "GET", &format!("/v1/tags?uri={}", urlencoding(&uri)), None).await;
    assert_eq!(mine["tags"].as_array().unwrap().len(), 1);
    assert_eq!(mine["tags"][0]["label"], "funk");

    // Subsonic internet radio maps onto the node's saved stations.
    let (st, _) = call(&app, "GET", "/rest/createInternetRadioStation?streamUrl=https%3A%2F%2Fice1.somafm.com%2Fgroovesalad-128-mp3&name=Groove%20Salad&homepageUrl=https%3A%2F%2Fsomafm.com&f=json&u=pubky&p=x&v=1.16.1&c=t", None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getInternetRadioStations?f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    let radio = &sub["subsonic-response"]["internetRadioStations"]["internetRadioStation"];
    assert_eq!(radio.as_array().unwrap().len(), 1, "{sub}");
    assert_eq!(radio[0]["name"], "Groove Salad");
    assert_eq!(radio[0]["homePageUrl"], "https://somafm.com");
    let sid = radio[0]["id"].as_str().unwrap().to_string();
    let (_, saved) = call(&app, "GET", "/v1/radio/stations", None).await;
    assert_eq!(
        saved["stations"][0]["id"], sid,
        "the same list as the node's Radio screen"
    );
    let (st, _) = call(&app, "GET", &format!("/rest/updateInternetRadioStation?id={sid}&streamUrl=https%3A%2F%2Fice1.somafm.com%2Fgroovesalad-256-mp3&name=Groove%20Salad%20256&f=json&u=pubky&p=x&v=1.16.1&c=t"), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getInternetRadioStations?f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    let radio = &sub["subsonic-response"]["internetRadioStations"]["internetRadioStation"];
    assert_eq!(radio.as_array().unwrap().len(), 1);
    assert_eq!(radio[0]["name"], "Groove Salad 256");
    let sid2 = radio[0]["id"].as_str().unwrap().to_string();
    let (_, sub) = call(
        &app,
        "GET",
        &format!("/rest/deleteInternetRadioStation?id={sid2}&f=json&u=pubky&p=x&v=1.16.1&c=t"),
        None,
    )
    .await;
    assert_eq!(sub["subsonic-response"]["status"], "ok", "{sub}");
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getInternetRadioStations?f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert!(
        sub["subsonic-response"]["internetRadioStations"]["internetRadioStation"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Reviews: one per target, edits keep the id, a rating alone is fine.
    let (st, r) = call(
        &app,
        "PUT",
        "/v1/reviews",
        Some(serde_json::json!({"track_id": tagged_id, "rating": 4})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let rid = r["id"].as_str().unwrap().to_string();
    assert_eq!(r["rating"], 4);
    let (st, r2) = call(
        &app,
        "PUT",
        "/v1/reviews",
        Some(serde_json::json!({"track_id": tagged_id, "rating": 5, "text": "  Desert island.  "})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r2}");
    assert_eq!(r2["id"], rid, "editing keeps the post id");
    assert_eq!(r2["text"], "Desert island.");
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/reviews",
        Some(serde_json::json!({"track_id": tagged_id, "rating": 11})),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/reviews",
        Some(serde_json::json!({"track_id": tagged_id})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    if let Some(u) = untagged {
        let (st, _) = call(
            &app,
            "PUT",
            "/v1/reviews",
            Some(serde_json::json!({"track_id": u["id"], "rating": 3})),
        )
        .await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    }
    let (_, mine) = call(&app, "GET", &format!("/v1/reviews?track_id={tagged_id}"), None).await;
    assert_eq!(mine["reviews"].as_array().unwrap().len(), 1);
    assert_eq!(mine["reviews"][0]["rating"], 5);
    let (_, all) = call(&app, "GET", "/v1/reviews", None).await;
    assert_eq!(all["reviews"].as_array().unwrap().len(), 1);
    let (st, _) = call(&app, "DELETE", &format!("/v1/reviews?track_id={tagged_id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, mine) = call(&app, "GET", &format!("/v1/reviews?track_id={tagged_id}"), None).await;
    assert!(mine["reviews"].as_array().unwrap().is_empty());

    // Search spans tracks, albums, artists and genres.
    let (st, sr) = call(&app, "GET", "/v1/library/search?q=lists", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!sr["albums"].as_array().unwrap().is_empty(), "{sr}");
    let (_, sr) = call(&app, "GET", "/v1/library/search?q=tester", None).await;
    assert_eq!(sr["artists"][0]["name"], "Tester");
    let (_, sr) = call(&app, "GET", "/v1/library/search?q=disco", None).await;
    assert_eq!(sr["genres"][0]["name"], "Disco");
    assert!(
        !sr["tracks"].as_array().unwrap().is_empty(),
        "genre words reach the track search too"
    );

    // Genres come from the files' tags, split on separators.
    let (st, genres) = call(&app, "GET", "/v1/library/genres", None).await;
    assert_eq!(st, StatusCode::OK);
    let names: Vec<&str> = genres
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["value"].as_str().or(g["name"].as_str()).unwrap())
        .collect();
    assert_eq!(names, vec!["Disco", "Funk"], "{genres}");
    assert_eq!(genres[0]["tracks"], 2);
    let gid = genres[0]["id"].as_i64().unwrap();
    let (st, d) = call(&app, "GET", &format!("/v1/library/genres/{gid}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(d["genre"]["name"], "Disco");
    assert_eq!(d["tracks"].as_array().unwrap().len(), 2);
    assert_eq!(d["tracks"][0]["genres"], serde_json::json!(["Disco", "Funk"]));
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getGenres?f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert_eq!(sub["subsonic-response"]["genres"]["genre"][0]["value"], "Disco");
    assert_eq!(sub["subsonic-response"]["genres"]["genre"][0]["songCount"], 2);
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getSongsByGenre?genre=funk&count=5&f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert_eq!(
        sub["subsonic-response"]["songsByGenre"]["song"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        sub["subsonic-response"]["songsByGenre"]["song"][0]["genre"],
        "Disco"
    );
    let (_, sub) = call(
        &app,
        "GET",
        "/rest/getAlbumList2?type=byGenre&genre=Disco&f=json&u=pubky&p=x&v=1.16.1&c=t",
        None,
    )
    .await;
    assert!(!sub["subsonic-response"]["albumList2"]["album"]
        .as_array()
        .unwrap()
        .is_empty());
}

fn urlencoding(s: &str) -> String {
    s.replace(':', "%3A").replace('/', "%2F")
}

/// Albums without embedded art get their cover from the Cover Art Archive
/// (pointed at a local server here), once; the file is then served from disk.
#[tokio::test]
async fn covers_fall_back_to_the_cover_art_archive() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let hits = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let h = hits.clone();
    let caa = axum::Router::new().route(
        "/release/{mbid}/front-500",
        axum::routing::get(move |axum::extract::Path(mbid): axum::extract::Path<String>| {
            let h = h.clone();
            async move {
                h.fetch_add(1, Ordering::SeqCst);
                if mbid == MB2 {
                    (
                        StatusCode::OK,
                        [("content-type", "image/png")],
                        b"\x89PNG\r\n\x1a\n-fake".to_vec(),
                    )
                } else {
                    (
                        StatusCode::NOT_FOUND,
                        [("content-type", "text/plain")],
                        Vec::new(),
                    )
                }
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, caa).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    // Tagged with a release id but no picture frame: the archive is asked.
    let path = music.join("bare.wav");
    {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 44_100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&path, spec).unwrap();
        for i in 0..2205 {
            w.write_sample((i % 50) as i16).unwrap();
            w.write_sample(-((i % 50) as i16)).unwrap();
        }
        w.finalize().unwrap();
        let mut t = id3::Tag::new();
        t.set_title("Bare");
        t.set_artist("Tester");
        t.set_album("No Art");
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Album Id".into(),
            value: MB2.into(),
        });
        t.write_to_path(&path, id3::Version::Id3v24).unwrap();
    }
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        OutputRegistry::new(),
    );
    *s.caa_base.write().unwrap() = format!("http://127.0.0.1:{port}");
    let app = router(s.clone());
    call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (_, albums) = call(&app, "GET", "/v1/library/albums", None).await;
    let album = albums
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["title"] == "No Art")
        .unwrap();
    assert_eq!(album["release_mbid"], MB2);
    let id = album["id"].as_i64().unwrap();
    for round in 0..2 {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/library/albums/{id}/cover"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "round {round}");
        assert_eq!(resp.headers()["content-type"], "image/png");
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], b"\x89PNG\r\n\x1a\n-fake");
    }
    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "fetched once, then served from the art dir"
    );
    let art = s.library.lock().unwrap().album_art(id).unwrap().unwrap();
    assert_eq!(art.source, "coverartarchive");
    assert!(art.file.starts_with(dir.path().join("art")));
}

/// Artist pages pull a portrait and a biography through MusicBrainz →
/// Wikidata → Wikipedia (all mocked here), once, then from the cache.
#[tokio::test]
async fn artist_info_comes_from_open_sources_and_is_cached() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let hits = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let h = hits.clone();
    let count = move || {
        h.fetch_add(1, Ordering::SeqCst);
    };
    let (c1, c2, c3, c4) = (count.clone(), count.clone(), count.clone(), count.clone());
    let mock = axum::Router::new()
        .route(
            "/ws/2/artist/{mbid}",
            axum::routing::get(move || {
                c1();
                async {
                    axum::Json(serde_json::json!({"relations": [
                        {"type": "wikidata", "url": {"resource": "https://www.wikidata.org/wiki/Q1"}},
                        {"type": "official homepage", "url": {"resource": "https://daftpunk.example"}}]}))
                }
            }),
        )
        .route(
            "/wiki/Special:EntityData/{q}",
            axum::routing::get(move || {
                c2();
                async {
                    axum::Json(serde_json::json!({"entities": {"Q1": {
                        "claims": {"P18": [{"mainsnak": {"datavalue": {"value": "Daft Punk 2013.jpg"}}}]},
                        "sitelinks": {"enwiki": {"title": "Daft Punk"}}}}}))
                }
            }),
        )
        .route(
            "/api/rest_v1/page/summary/{title}",
            axum::routing::get(move || {
                c3();
                async {
                    axum::Json(
                        serde_json::json!({"extract": "Daft Punk were a French electronic music duo.",
                        "content_urls": {"desktop": {"page": "https://en.wikipedia.org/wiki/Daft_Punk"}}}),
                    )
                }
            }),
        )
        .route(
            "/wiki/Special:FilePath/{file}",
            axum::routing::get(move || {
                c4();
                async {
                    (
                        [("content-type", "image/jpeg")],
                        b"\xFF\xD8\xFFfake-jpeg".to_vec(),
                    )
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("a.wav"), "Get Lucky", Some(MB));
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        OutputRegistry::new(),
    );
    {
        let base = format!("http://127.0.0.1:{port}");
        let mut b = s.info_bases.write().unwrap();
        b.musicbrainz = base.clone();
        b.wikidata = base.clone();
        b.wikipedia = base.clone();
        b.commons = base;
    }
    let app = router(s.clone());
    call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (_, artists) = call(&app, "GET", "/v1/library/artists", None).await;
    let artist = artists
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Tester")
        .unwrap();
    assert_eq!(artist["mbid"], MB);
    let id = artist["id"].as_i64().unwrap();
    for _ in 0..2 {
        let (st, info) = call(&app, "GET", &format!("/v1/library/artists/{id}/info"), None).await;
        assert_eq!(st, StatusCode::OK, "{info}");
        assert_eq!(info["bio"], "Daft Punk were a French electronic music duo.");
        assert_eq!(info["image"], true);
        assert_eq!(info["homepage"], "https://daftpunk.example");
        assert_eq!(info["wikipedia"], "https://en.wikipedia.org/wiki/Daft_Punk");
    }
    assert_eq!(
        hits.load(Ordering::SeqCst),
        4,
        "four upstream calls, then the cache"
    );
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/v1/library/artists/{id}/image"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["content-type"], "image/jpeg");
    let (st, _) = call(&app, "GET", "/v1/library/artists/999/info", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

/// Where each item plays from (play_from.rs): the library first by default, a direct file link,
/// a service that is not connected with its reason, pins that survive reordering, and the
/// playlist's own order next to the node's global one.
#[tokio::test]
async fn items_resolve_their_source_with_pins_and_orders() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("tagged.wav"), "Tagged", Some(MB));
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs,
    );
    s.zones_for_all_outputs();
    let app = router(s.clone());
    call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let song = format!("https://musicbrainz.org/recording/{MB}");
    let file = "https://archive.org/download/cornellgem/1.%20Minglewood%20Blues.mp3";
    let tidal = "https://tidal.com/track/50850120";
    let (st, pl) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({"name": "Mixed", "uris": [song, file, tidal]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    let id = pl["summary"]["id"].as_str().unwrap().to_string();

    let (st, pf) = call(&app, "GET", &format!("/v1/playlists/{id}/play-from"), None).await;
    assert_eq!(st, StatusCode::OK, "{pf}");
    assert_eq!(pf["own_order"], false);
    assert_eq!(
        pf["order"]["order"],
        serde_json::json!(["library", "tidal", "qobuz", "spotify", "jamendo"])
    );
    let items = pf["items"].as_array().unwrap();
    assert_eq!(items[0]["plays_from"]["service"], "library");
    assert!(items[0]["track_id"].is_i64());
    assert_eq!(items[0]["title"], "Tagged");
    assert_eq!(items[1]["plays_from"]["service"], "archive");
    assert!(items[2]["plays_from"].is_null(), "{}", items[2]);
    assert_eq!(items[2]["reason"], "Not on your connected services");
    assert_eq!(items[2]["connect"], serde_json::json!(["tidal"]));
    assert_eq!(items[2]["sources"][0]["mode"], "none");

    // Pin item 0 to TIDAL: not connected here, so the order still decides, and the chip says so
    let (st, _) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/items/0/source"),
        Some(serde_json::json!({"service": "tidal", "uri": tidal})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, pf) = call(&app, "GET", &format!("/v1/playlists/{id}/play-from"), None).await;
    assert_eq!(pf["items"][0]["pin"]["service"], "tidal");
    assert_eq!(pf["items"][0]["pin_unavailable"], true);
    assert_eq!(pf["items"][0]["plays_from"]["service"], "library");
    assert!(pf["items"][0]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["service"] == "tidal"));

    // Reordering keeps the pin with its item
    let (_, d) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}"),
        Some(serde_json::json!({"uris": [tidal, file, song]})),
    )
    .await;
    assert_eq!(d["playlist"]["items"][2]["source"]["service"], "tidal", "{d}");
    assert!(d["playlist"]["items"][0].get("source").is_none());
    // Auto clears it
    let (_, d) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/items/2/source"),
        Some(serde_json::json!({"service": null})),
    )
    .await;
    assert!(d["playlist"]["items"][2].get("source").is_none(), "{d}");

    // The playlist's own order, then back to the node's
    let (st, _) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/order"),
        Some(serde_json::json!({"order": ["soundcloud"]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (_, d) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/order"),
        Some(serde_json::json!({"order": ["spotify", "tidal"]})),
    )
    .await;
    assert_eq!(
        d["playlist"]["source_order"],
        serde_json::json!(["spotify", "tidal", "qobuz", "library", "jamendo"])
    );
    let (_, pf) = call(&app, "GET", &format!("/v1/playlists/{id}/play-from"), None).await;
    assert_eq!(
        pf["own_order"], false,
        "legacy collection order is retained but no longer applied"
    );
    assert_eq!(pf["order"]["order"][0], "library", "personal/default order wins");
    let (_, unchanged) = call(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
    assert_eq!(
        unchanged["playlist"]["source_order"], d["playlist"]["source_order"],
        "reads preserve legacy data"
    );
    assert_eq!(
        pf["items"][2]["plays_from"]["service"], "library",
        "the only usable source"
    );
    let (_, d) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/order"),
        Some(serde_json::json!({"order": null})),
    )
    .await;
    assert!(d["playlist"].get("source_order").is_none());

    // The node's global order
    let (_, o) = call(
        &app,
        "PUT",
        "/v1/play-order",
        Some(serde_json::json!({"order": ["tidal"]})),
    )
    .await;
    assert_eq!(
        o["order"],
        serde_json::json!(["tidal", "qobuz", "library", "spotify", "jamendo"])
    );
    assert_eq!(o["services"][0]["connected"], false);
    let (_, o) = call(&app, "GET", "/v1/play-order", None).await;
    assert_eq!(o["order"][0], "tidal");

    // Playing queues what plays here and reports the rest
    let zone = s.zones.list()[0].id.to_string();
    let (st, r) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/play"),
        Some(serde_json::json!({"zone": zone})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["queued"], 2);
    assert_eq!(r["missing"], serde_json::json!([tidal]));
}

/// A playlist (or collection) played into a zone with shuffle on replaces its queue shuffled, the
/// playlist's order kept as the original one; with shuffle off it plays in that order.
#[tokio::test]
async fn a_playlist_played_with_shuffle_on_plays_shuffled() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    let sent: Vec<String> = (0..10).map(|i| format!("n{i}")).collect();
    for t in &sent {
        write_wav(&music.join(format!("{t}.wav")), t, None);
    }
    let settings = settings_for(dir.path(), "shuffled", Some(music.clone()), None);
    let db = settings.db_path.clone();
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(settings, Library::open(&db).unwrap(), outputs);
    s.zones_for_all_outputs();
    let app = router(s.clone());
    let (st, _) = call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (_, found) = call(&app, "GET", "/v1/library/tracks?limit=50", None).await;
    let tracks = found["tracks"].as_array().unwrap();
    let ids: Vec<i64> = sent
        .iter()
        .map(|t| {
            tracks.iter().find(|x| x["title"] == *t).unwrap()["id"]
                .as_i64()
                .unwrap()
        })
        .collect();
    let (st, pl) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({"name": "Ten", "track_ids": ids})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    let zone = s.zones.get(&ZoneId::new("null-output")).unwrap();
    let titles = |z: &serde_json::Value| -> Vec<String> {
        z["queue"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["title"].as_str().unwrap_or_default().to_string())
            .collect()
    };
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/zones/null-output/shuffle",
        Some(serde_json::json!({"shuffle": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // A shuffle leaves ten items as they were once in 10! tries: play it again then
    let mut played = Vec::new();
    for _ in 0..3 {
        let (st, r) = call(
            &app,
            "POST",
            &format!("/v1/playlists/{id}/play"),
            Some(serde_json::json!({"zone": "null-output"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{r}");
        assert_eq!(r["queued"], 10, "{r}");
        let (_, z) = call(&app, "GET", "/v1/zones/null-output", None).await;
        assert_eq!(z["shuffle"], true, "{z}");
        played = titles(&z);
        if played != sent {
            break;
        }
    }
    assert_eq!(played.len(), sent.len(), "the zone holds the whole playlist");
    assert_ne!(played, sent, "plays shuffled");
    let order = zone.shuffle_order().expect("shuffled");
    let original: Vec<String> = order.iter().map(|i| played[*i].clone()).collect();
    assert_eq!(original, sent, "the playlist's order is the original order");
    // Shuffle off: it plays in the playlist's order
    call(
        &app,
        "PUT",
        "/v1/zones/null-output/shuffle",
        Some(serde_json::json!({"shuffle": false})),
    )
    .await;
    let (st, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/play"),
        Some(serde_json::json!({"zone": "null-output"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, z) = call(&app, "GET", "/v1/zones/null-output", None).await;
    assert_eq!((titles(&z), z["shuffle"].as_bool()), (sent.clone(), Some(false)));
    zone.stop();
}

fn settings_for(
    dir: &std::path::Path,
    name: &str,
    music: Option<std::path::PathBuf>,
    token: Option<&str>,
) -> NodeSettings {
    let db = dir.join(format!("{name}.sqlite"));
    NodeSettings {
        name: name.into(),
        version: "0".into(),
        db_path: db,
        scan_folders: music.into_iter().collect(),
        art_dir: dir.join(format!("{name}-art")),
        mirror_dir: dir.join(format!("{name}-homeserver")),
        pipeline: PipelineConfig::default(),
        token: token.map(str::to_string),
        subsonic_user: "pubky".into(),
        pubky: Default::default(),
        public_url: "http://127.0.0.1:7788".into(),
        upnp: false,
        cast: false,
        slimproto_port: 0,
        session_secret_path: None,
        tidal: Default::default(),
        spotify: Default::default(),
        acoustid_key: String::new(),
        jamendo: Default::default(),
    }
}

/// Your own Subsonic server as a source (step 5.1): node B connects to node A's Subsonic API
/// (any OpenSubsonic server would do), searches it, plays a song from it, shows its covers and
/// imports its playlist by MusicBrainz id. The password never comes back from the API.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_subsonic_server_is_a_source() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("tagged.wav"), "Tagged", Some(MB));
    // Node A: the server
    let a = NodeState::new(
        settings_for(dir.path(), "a", Some(music.clone()), Some("sesame")),
        Library::open(&dir.path().join("a.sqlite")).unwrap(),
        OutputRegistry::new(),
    );
    let app_a = router(a.clone());
    let req = |m: &str, u: &str, b: Option<serde_json::Value>| {
        let mut r = Request::builder()
            .method(m)
            .uri(u)
            .header("authorization", "Bearer sesame");
        if b.is_some() {
            r = r.header("content-type", "application/json");
        }
        r.body(match b {
            Some(b) => Body::from(b.to_string()),
            None => Body::empty(),
        })
        .unwrap()
    };
    let resp = app_a
        .clone()
        .oneshot(req("POST", "/v1/library/scan", Some(serde_json::json!({}))))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    for _ in 0..500 {
        if !a.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let resp = app_a
        .clone()
        .oneshot(req("POST", "/v1/playlists", Some(serde_json::json!({"name": "From the NAS", "uris": [format!("https://musicbrainz.org/recording/{MB}")]}))))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app_a).await.unwrap() });

    // Node B: connects to it
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let b = NodeState::new(
        settings_for(dir.path(), "b", None, None),
        Library::open(&dir.path().join("b.sqlite")).unwrap(),
        outputs,
    );
    b.zones_for_all_outputs();
    let app = router(b.clone());
    let (st, e) = call(
        &app,
        "PUT",
        "/v1/sources/subsonic/server",
        Some(serde_json::json!({"url": format!("http://127.0.0.1:{port}/rest"), "user": "pubky", "password": "wrong"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "a wrong password is refused: {e}");
    let (st, v) = call(
        &app,
        "PUT",
        "/v1/sources/subsonic/server",
        Some(serde_json::json!({"url": format!("http://127.0.0.1:{port}"), "user": "pubky", "password": "sesame"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["name"], "Odeion node");
    assert!(!v.to_string().contains("sesame"));
    let (_, sources) = call(&app, "GET", "/v1/sources", None).await;
    assert!(sources
        .as_array()
        .unwrap()
        .iter()
        .any(|x| x["id"] == "subsonic" && x["status"] == "ready"));

    let (st, r) = call(&app, "GET", "/v1/sources/subsonic/search?q=Tagged", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let song = r["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["kind"] == "track")
        .unwrap()
        .clone();
    assert_eq!(song["url"], format!("https://musicbrainz.org/recording/{MB}"));
    let uri = song["uri"].as_str().unwrap().to_string();
    assert!(uri.starts_with("subsonic:track:"), "{uri}");
    assert!(!r.to_string().contains("sesame"));
    let (_, ra) = call(&app, "GET", "/v1/sources/subsonic/search?q=Lists", None).await;
    let album = ra["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["kind"] == "album")
        .unwrap()
        .clone();
    let (st, al) = call(
        &app,
        "GET",
        &format!("/v1/sources/subsonic/items/{}", album["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{al}");
    assert_eq!(al["tracks"][0]["url"], uri);

    // Plays in a zone, from a freshly signed stream URL
    let zid = b.zones.list()[0].id.to_string();
    let (st, q) = call(
        &app,
        "POST",
        &format!("/v1/zones/{zid}/queue"),
        Some(serde_json::json!({"items": [{"uri": uri, "title": "Tagged"}], "replace": true, "play": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{q}");
    let zone = b.zones.get(&ZoneId::new(&zid)).unwrap();
    assert_eq!(zone.wait_stopped().await.error, None);

    // Browsers get the stream and covers relayed
    let id = uri.trim_start_matches("subsonic:track:");
    let resp = app
        .clone()
        .oneshot(
            Request::get(format!("/v1/sources/subsonic/stream/{id}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&bytes[..4], b"RIFF", "the original file");

    // Its playlists import by MusicBrainz id
    let (st, pls) = call(&app, "GET", "/v1/sources/subsonic/playlists", None).await;
    assert_eq!(st, StatusCode::OK, "{pls}");
    assert_eq!(pls[0]["name"], "From the NAS");
    let (st, imp) = call(
        &app,
        "POST",
        &format!(
            "/v1/sources/subsonic/playlists/{}/import",
            pls[0]["id"].as_str().unwrap()
        ),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{imp}");
    assert_eq!(imp["imported"], 1);
    assert_eq!(
        imp["playlist"]["playlist"]["items"][0]["uri"],
        format!("https://musicbrainz.org/recording/{MB}")
    );

    let (_, v) = call(&app, "DELETE", "/v1/sources/subsonic/server", None).await;
    assert_eq!(v["connected"], false);
    let (st, _) = call(&app, "GET", "/v1/sources/subsonic/search?q=x", None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
}

async fn upload(app: &axum::Router, uri: &str, bytes: Vec<u8>) -> (StatusCode, serde_json::Value) {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/octet-stream")
        .body(Body::from(bytes))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
    )
}

/// Moving from Roon with its exports (SYNTHETIC fixtures in Roon's shape, tests/fixtures/roon/):
/// a dry run reports, the import applies what was chosen, and every miss says why.
#[tokio::test]
async fn roon_exports_move_over_with_a_report() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("tagged.wav"), "Tagged", Some(MB));
    write_wav(&music.join("untagged.wav"), "Untagged", None);
    let s = NodeState::new(
        settings_for(dir.path(), "roon", Some(music.clone()), None),
        Library::open(&dir.path().join("roon.sqlite")).unwrap(),
        OutputRegistry::new(),
    );
    let app = router(s.clone());
    call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let fx = |n: &str| {
        std::fs::read(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/roon")
                .join(n),
        )
        .unwrap()
    };

    // Tracks: a dry run changes nothing
    let (st, r) = upload(
        &app,
        "/v1/import/roon?file=SYNTHETIC-roon-tracks.xlsx",
        fx("SYNTHETIC-roon-tracks.xlsx"),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["kind"], "tracks");
    assert_eq!(
        (r["rows"].as_u64(), r["matched"].as_u64(), r["unmatched"].as_u64()),
        (Some(3), Some(2), Some(1)),
        "{r}"
    );
    assert_eq!(
        r["not_identified"], 1,
        "the untagged favourite needs an identity first: {r}"
    );
    assert_eq!(r["bookmarks"], 1);
    assert_eq!(r["favourites"], 1, "the deprecated name too");
    assert_eq!(r["dry_run"], true);
    assert_eq!(r["tags_found"][0], serde_json::json!(["late night", 2]));
    let reasons: Vec<&str> = r["misses"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["reason"].as_str().unwrap())
        .collect();
    assert!(
        reasons.iter().any(|x| x.starts_with("not in this library")),
        "{reasons:?}"
    );
    assert!(reasons.iter().any(|x| x.contains("identify it")), "{reasons:?}");
    let (_, favs) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert!(!favs.to_string().contains(MB), "nothing written by a dry run");

    // Then for real, with the tags made public on purpose
    let (st, r) = upload(
        &app,
        "/v1/import/roon?file=SYNTHETIC-roon-tracks.xlsx&dry_run=false&tags=true",
        fx("SYNTHETIC-roon-tracks.xlsx"),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        (r["bookmarks"].as_u64(), r["tags_added"].as_u64()),
        (Some(1), Some(2)),
        "{r}"
    );
    let (_, favs) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert!(favs.to_string().contains(MB), "{favs}");
    let (_, tags) = call(&app, "GET", "/v1/tags", None).await;
    assert!(
        tags.to_string().contains("classics") && tags.to_string().contains("late-night"),
        "{tags}"
    );

    // Albums
    let (st, r) = upload(
        &app,
        "/v1/import/roon?file=SYNTHETIC-roon-albums.csv",
        fx("SYNTHETIC-roon-albums.csv"),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["kind"], "albums");
    assert_eq!(
        (r["matched"].as_u64(), r["unmatched"].as_u64()),
        (Some(1), Some(1)),
        "{r}"
    );

    // A playlist
    let (st, r) = upload(
        &app,
        "/v1/import/roon?file=SYNTHETIC-roon-playlist.xlsx&dry_run=false",
        fx("SYNTHETIC-roon-playlist.xlsx"),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["kind"], "playlist");
    assert_eq!(r["name"], "Late night");
    assert_eq!(
        (r["matched"].as_u64(), r["unmatched"].as_u64()),
        (Some(1), Some(1))
    );
    // The row not in this library stays in the playlist as a search for its words (B4)
    assert_eq!(
        (r["playlist"]["imported"].as_u64(), r["playlist"]["kept"].as_u64()),
        (Some(1), Some(1)),
        "{r}"
    );

    // Not an export
    let (st, _) = upload(&app, "/v1/import/roon?file=x.csv", b"Foo,Bar\n1,2\n".to_vec()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

/// A node with these songs, scanned, and its database's path.
async fn node_with(
    dir: &std::path::Path,
    token: Option<&str>,
    songs: &[(&str, Option<&str>)],
) -> (Arc<NodeState>, std::path::PathBuf) {
    let music = dir.join("music");
    std::fs::create_dir_all(&music).unwrap();
    for (title, mbid) in songs {
        write_wav(&music.join(format!("{title}.wav")), title, *mbid);
    }
    let settings = settings_for(dir, "imports", Some(music.clone()), token);
    let db = settings.db_path.clone();
    let s = NodeState::new(settings, Library::open(&db).unwrap(), OutputRegistry::new());
    s.start_scan(vec![music]).unwrap();
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(
        s.library.lock().unwrap().list_tracks(None, 100).unwrap().len(),
        songs.len()
    );
    (s, db)
}

/// Sends `body` whole, as a page does, and only then reads the answer.
async fn send_whole(port: u16, uri: &str, token: &str, body: &[u8]) -> (u16, serde_json::Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut c = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let head = format!(
        "POST {uri} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nauthorization: Bearer {token}\r\ncontent-type: application/octet-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    c.write_all(head.as_bytes()).await.unwrap();
    if let Err(e) = c.write_all(body).await {
        panic!("{uri}: cut off while sending {} bytes: {e}", body.len());
    }
    let mut answer = Vec::new();
    if let Err(e) = c.read_to_end(&mut answer).await {
        panic!("{uri}: no answer to {} bytes: {e}", body.len());
    }
    let answer = String::from_utf8(answer).unwrap();
    let (head, json) = answer.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (
        status,
        serde_json::from_str(json).unwrap_or(serde_json::Value::Null),
    )
}

/// A list of `size` bytes: two songs, and a long column no import reads.
fn list_of(size: usize) -> Vec<u8> {
    let mut v =
        b"Title,Track Artist,Album,Length,Notes\nTagged,Tester,Lists,0:01,\nLost,Nobody,Lists,0:01,".to_vec();
    v.resize(size, b'x');
    v
}

/// A large library's Roon export is more than the 2 MB a route takes by default. Both imports take
/// 32 MB; past that the node says so, also to a page that goes on sending.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_file_is_imported_and_one_too_large_is_said() {
    const LIMIT: usize = 32 << 20;
    let dir = tempfile::tempdir().unwrap();
    let (s, _) = node_with(dir.path(), Some("secret"), &[("Tagged", Some(MB))]).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(pm_api::serve_listener(s, listener));
    let lists = [
        "/v1/import/roon?file=List.csv",
        "/v1/playlists/import/file?file=List.csv",
    ];
    let mut wrong = Vec::new();
    for uri in lists {
        for size in [3 << 20, LIMIT] {
            let (st, r) = send_whole(port, uri, "secret", &list_of(size)).await;
            let read = r["rows"].as_u64().or(r["parsed"].as_u64());
            if (st, read) != (200, Some(2)) {
                wrong.push(format!("{uri}, {size} bytes: {st} {r}"));
            }
        }
        let (st, r) = send_whole(port, uri, "other", &list_of(100)).await;
        assert_eq!(st, 401, "{uri}: {r}");
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    for uri in lists {
        for size in [LIMIT + 1, 2 * LIMIT] {
            let (st, r) = send_whole(port, uri, "secret", &list_of(size)).await;
            assert_eq!(st, 413, "{uri}: {r}");
            assert_eq!(
                r["error"], "This file is too big for the node. It takes files of up to 32 MB.",
                "{uri}"
            );
        }
    }
}

/// A database error halfway through a Roon import leaves nothing of it behind.
#[tokio::test]
async fn a_roon_import_that_fails_halfway_leaves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (s, db) = node_with(dir.path(), None, &[("First", Some(MB)), ("Second", Some(MB2))]).await;
    let app = router(s);
    let export = "Title,Track Artist,Album Artist,Album,Tags,Favorite\nFirst,Tester,,Lists,calm,Yes\nSecond,Tester,,Lists,loud,Yes\n";
    let uri = "/v1/import/roon?file=Tracks.csv&dry_run=false&tags=true";
    let kept = |app: axum::Router| async move {
        let (_, b) = call(&app, "GET", "/v1/bookmarks", None).await;
        let (_, t) = call(&app, "GET", "/v1/tags", None).await;
        (
            b["uris"].as_array().unwrap().len(),
            t["tags"].as_array().or(t.as_array()).unwrap().len(),
        )
    };
    let broken = |on: &str| {
        let sql = format!(
            "DROP TRIGGER IF EXISTS broken; CREATE TRIGGER broken BEFORE INSERT ON {on}
             BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;"
        );
        rusqlite::Connection::open(&db)
            .unwrap()
            .execute_batch(&sql)
            .unwrap();
    };
    // The second bookmark, then the second tag
    for on in [
        "bookmarks WHEN (SELECT COUNT(*) FROM bookmarks) > 0",
        "tags WHEN (SELECT COUNT(*) FROM tags) > 0",
    ] {
        broken(on);
        let (st, r) = upload(&app, uri, export.into()).await;
        assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR, "{r}");
        assert_eq!(kept(app.clone()).await, (0, 0), "{on}");
    }
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute_batch("DROP TRIGGER broken")
        .unwrap();
    let (st, r) = upload(&app, uri, export.into()).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        (r["bookmarks"].as_u64(), r["tags_added"].as_u64()),
        (Some(2), Some(2))
    );
    assert_eq!(kept(app).await, (2, 2));
}

/// More songs than a collection holds: said by Roon's dry run already, not "Imported" with nothing in.
#[tokio::test]
async fn a_list_longer_than_a_collection_is_refused_in_words() {
    let dir = tempfile::tempdir().unwrap();
    let (s, _) = node_with(dir.path(), None, &[("Tagged", Some(MB)), ("Plain", None)]).await;
    let app = router(s);
    // (one more line, a song without an id yet, which wouldn't go in: not counted as if it did)
    let mut list = "Title,Track Artist,Album,Length\nPlain,Tester,Lists,0:01\n".to_string();
    for n in 0..10_001 {
        list += &format!("Lost {n},Nobody,Lists,0:01\n");
    }
    for uri in [
        "/v1/import/roon?file=Long.csv",
        "/v1/import/roon?file=Long.csv&dry_run=false",
        "/v1/playlists/import/file?file=Long.csv",
    ] {
        let (st, r) = upload(&app, uri, list.clone().into()).await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{uri}: {r}");
        assert_eq!(
            r["error"],
            "10001 songs of this list would go in. A collection holds up to 10000: split the list into parts.",
            "{uri}"
        );
    }
    let (_, l) = call(&app, "GET", "/v1/playlists", None).await;
    assert_eq!(l.as_array().unwrap().len(), 0);
    // Only checked against the library: fine
    let (st, r) = upload(&app, "/v1/import/roon?file=Long.csv&playlist=false", list.into()).await;
    assert_eq!((st, r["unmatched"].as_u64()), (StatusCode::OK, Some(10_001)));
}

/// A page that never got the answer to its import sends it again with the same id: the collection
/// of the first is the answer, also after a restart. Another id, another file, or a collection
/// deleted since makes a new one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_import_sent_again_makes_no_second_collection() {
    let dir = tempfile::tempdir().unwrap();
    let (s, db) = node_with(dir.path(), None, &[("Tagged", Some(MB))]).await;
    let app = router(s);
    let list = "Title,Track Artist,Album,Length\nTagged,Tester,Lists,0:01\nLost,Nobody,Lists,0:01\n";
    let count = |app: axum::Router| async move {
        let (_, l) = call(&app, "GET", "/v1/playlists", None).await;
        l.as_array().unwrap().len()
    };
    let mut have = 0;
    for (uri, at, [one, two]) in [
        (
            "/v1/import/roon?file=Mix.csv&dry_run=false&import_id=",
            "/playlist",
            ["r1", "r2"],
        ),
        (
            "/v1/playlists/import/file?file=Mix.csv&import_id=",
            "",
            ["p1", "p2"],
        ),
    ] {
        let send = |app: axum::Router, id: &'static str, list: String| async move {
            let (st, r) = upload(&app, &format!("{uri}{id}"), list.into()).await;
            assert_eq!(st, StatusCode::OK, "{r}");
            r.pointer(at).unwrap().clone()
        };
        // (both under way at once: the first took longer than the page waited)
        let (a, b) = tokio::join!(
            send(app.clone(), one, list.into()),
            send(app.clone(), one, list.into())
        );
        // (one of them made it; the other's answer comes without the lines)
        let (a, b) = if b["unresolved"] == serde_json::json!([]) {
            (a, b)
        } else {
            (b, a)
        };
        assert_eq!(a["unresolved"].as_array().unwrap().len(), 1, "{a}");
        let mut noted = a.clone();
        noted["unresolved"] = serde_json::json!([]);
        assert_eq!(b, noted, "{uri}: the first one's answer");
        assert_eq!(
            (a["imported"].as_u64(), a["kept"].as_u64()),
            (Some(1), Some(1)),
            "{a}"
        );
        have += 1;
        assert_eq!(count(app.clone()).await, have, "{uri}: sent twice");
        // After a restart
        let settings = settings_for(dir.path(), "imports", None, None);
        let again = router(NodeState::new(
            settings,
            Library::open(&db).unwrap(),
            OutputRegistry::new(),
        ));
        assert_eq!(send(again, one, list.into()).await, noted, "{uri}");
        // On purpose: another id, another file, none at all
        for (id, list) in [
            (two, list.to_string()),
            (one, list.replace("Lost", "Gone")),
            ("", list.to_string()),
            ("", list.to_string()),
        ] {
            let c = send(app.clone(), id, list).await;
            assert_ne!(c["id"], a["id"], "{uri}{id}");
            have += 1;
            assert_eq!(count(app.clone()).await, have, "{uri}{id}");
        }
        // Deleted since: made anew
        let (st, r) = call(
            &app,
            "DELETE",
            &format!("/v1/playlists/{}", a["id"].as_str().unwrap()),
            None,
        )
        .await;
        assert!(st.is_success(), "{st} {r}");
        assert_ne!(send(app.clone(), one, list.into()).await["id"], a["id"], "{uri}");
        assert_eq!(
            count(app.clone()).await,
            have,
            "{uri}: deleted, then imported again"
        );
    }
    // A line's address may have a sign-in in it: it isn't kept anywhere
    let m3u = "#EXTM3U\n#EXTINF:1,Nobody - Secret\nhttp://nas:8096/stream?api_key=hunter2\n";
    let uri = "/v1/playlists/import/file?file=nas.m3u&import_id=nas";
    let (st, r) = upload(&app, uri, m3u.into()).await;
    assert_eq!((st, r["kept"].as_u64()), (StatusCode::OK, Some(1)), "{r}");
    have += 1;
    let kept: String = rusqlite::Connection::open(&db)
        .unwrap()
        .query_row(
            "SELECT (SELECT group_concat(value) FROM settings) || (SELECT group_concat(json) FROM music_posts)",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        kept.contains(r["id"].as_str().unwrap()) && !kept.contains("hunter2"),
        "{kept}"
    );
    // The note can't be written: the collection isn't there either, and the import can be sent again
    let sql = "CREATE TRIGGER broken BEFORE INSERT ON settings WHEN NEW.key = 'imports.done'
               BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;";
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute_batch(sql)
        .unwrap();
    let uri = "/v1/playlists/import/file?file=Mix.csv&import_id=three";
    let (st, r) = upload(&app, uri, list.into()).await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR, "{r}");
    assert_eq!(count(app.clone()).await, have);
}

/// An album with no MusicBrainz ids gets its cover from Apple's iTunes Search API, but only
/// from a result whose title and artist match (mocked here), once, then from the art dir.
#[tokio::test]
async fn album_cover_falls_back_to_itunes_on_an_exact_match() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let searches = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    let (n, b) = (searches.clone(), base.clone());
    let mock = axum::Router::new()
        .route(
            "/search",
            axum::routing::get(
                move |axum::extract::Query(q): axum::extract::Query<
                    std::collections::HashMap<String, String>,
                >| {
                    n.fetch_add(1, Ordering::SeqCst);
                    let b = b.clone();
                    async move {
                        assert_eq!(q["entity"], "album");
                        assert_eq!(q["term"], "Daft Punk Homework");
                        axum::Json(serde_json::json!({"resultCount": 2, "results": [
                            {"collectionName": "Homework", "artistName": "Someone Else",
                             "artworkUrl100": format!("{b}/img/wrong/100x100bb.jpg")},
                            {"collectionName": "Homework (Remastered)", "artistName": "Daft Punk",
                             "artworkUrl100": format!("{b}/img/right/100x100bb.jpg")}]}))
                    }
                },
            ),
        )
        .route(
            "/img/{which}/{size}",
            axum::routing::get(
                |axum::extract::Path((which, size)): axum::extract::Path<(String, String)>| async move {
                    assert_eq!(which, "right", "only the matching result is fetched");
                    assert_eq!(size, "600x600bb.jpg");
                    ([("content-type", "image/jpeg")], b"\xff\xd8\xffitunes".to_vec())
                },
            ),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    pm_api::art::set_itunes_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    let path = music.join("01.wav");
    {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 44_100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&path, spec).unwrap();
        for i in 0..2205 {
            w.write_sample((i % 50) as i16).unwrap();
            w.write_sample(-((i % 50) as i16)).unwrap();
        }
        w.finalize().unwrap();
        let mut t = id3::Tag::new();
        t.set_title("Da Funk");
        t.set_artist("Daft Punk");
        t.set_album("Homework");
        t.write_to_path(&path, id3::Version::Id3v24).unwrap();
    }
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        OutputRegistry::new(),
    );
    let app = router(s.clone());
    call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (_, albums) = call(&app, "GET", "/v1/library/albums", None).await;
    let id = albums
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["title"] == "Homework")
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    for round in 0..2 {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/library/albums/{id}/cover"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "round {round}");
        assert_eq!(resp.headers()["content-type"], "image/jpeg");
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], b"\xff\xd8\xffitunes");
    }
    assert_eq!(
        searches.load(Ordering::SeqCst),
        1,
        "asked once, then served from the art dir"
    );
    assert_eq!(
        s.library.lock().unwrap().album_art(id).unwrap().unwrap().source,
        "itunes"
    );
}

/// Search keeps each source's answer 5 minutes; a playlist edit drops the library's, so the next
/// search already says the playlist's new count (it said the old one until the answer ran out).
#[tokio::test]
async fn search_says_a_playlists_new_count_right_after_an_edit() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs,
    );
    let app = router(s.clone());
    let (st, pl) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Late night",
            "uris": [
                format!("https://musicbrainz.org/recording/{MB}"),
                format!("https://musicbrainz.org/recording/{MB2}"),
            ],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    let found = |a: &serde_json::Value| -> (bool, Option<String>) {
        let hit = a["hits"]
            .as_array()
            .unwrap()
            .iter()
            .find(|h| h["kind"] == "playlist" && h["id"] == id.as_str())
            .cloned()
            .unwrap_or_else(|| panic!("no playlist hit in {a}"));
        (
            a["cached"].as_bool().unwrap_or(false),
            hit["subtitle"].as_str().map(str::to_string),
        )
    };
    let (st, a) = call(&app, "GET", "/v1/search?q=late%20night&in=library", None).await;
    assert_eq!(st, StatusCode::OK, "{a}");
    assert_eq!(found(&a), (false, Some("2 songs · your playlist".into())));
    // Asked again unchanged: the kept answer
    let (_, a) = call(&app, "GET", "/v1/search?q=late%20night&in=library", None).await;
    assert_eq!(found(&a), (true, Some("2 songs · your playlist".into())));
    // One link removed: searched again at once, the playlist has its new count
    let (st, r) = call(&app, "DELETE", &format!("/v1/playlists/{id}/items/0"), None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let (_, a) = call(&app, "GET", "/v1/search?q=late%20night&in=library", None).await;
    assert_eq!(found(&a), (false, Some("1 song · your playlist".into())));
}

#[tokio::test]
async fn from_queue_unmatched_message_ends_after_nothing_to_save() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs,
    );
    let app = router(s);
    let (st, body) = call(
        &app,
        "POST",
        "/v1/playlists/from-queue",
        Some(serde_json::json!({ "uris": ["https://example.com/unknown-stream"] })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    let err = body["error"].as_str().unwrap_or("");
    assert!(
        err.ends_with("so there is nothing to save"),
        "expected message ending at 'nothing to save', got: {err}"
    );
    assert!(!err.contains("press the ?"), "stale ? hint in: {err}");
}

#[tokio::test]
async fn hand_made_collection_keeps_duplicates_and_add_reports_already_in_by_isrc_or_mbid() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let lib = Library::open(&db).unwrap();
    lib.set_setting("isrc.of.tidal.101", "GBSIN0000001").unwrap();
    lib.set_setting("isrc.of.qobuz.201", "GBSIN0000001").unwrap();
    lib.set_setting("isrc.of.tidal.102", "GBREM0000002").unwrap();
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        lib,
        outputs,
    );
    let app = router(s);
    let (st, made) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "My Mix",
            "uris": ["https://tidal.com/track/101"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{made}");
    let id = made["summary"]["id"].as_str().unwrap().to_string();

    // Check GET /v1/playlists?has_uri= reports already_has: true for Qobuz track sharing ISRC, false for remix
    let (_, list_qobuz) = call(
        &app,
        "GET",
        "/v1/playlists?has_uri=https%3A%2F%2Fopen.qobuz.com%2Ftrack%2F201",
        None,
    )
    .await;
    assert_eq!(list_qobuz[0]["already_has"], true, "{list_qobuz}");
    let (_, list_remix) = call(
        &app,
        "GET",
        "/v1/playlists?has_uri=https%3A%2F%2Ftidal.com%2Ftrack%2F102",
        None,
    )
    .await;
    assert_ne!(list_remix[0]["already_has"], true, "{list_remix}");

    // Adding the Qobuz release STILL keeps two entries, and reports already_in == 1
    let (st, added) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/items"),
        Some(serde_json::json!({ "uris": ["https://open.qobuz.com/track/201"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{added}");
    assert_eq!(added["playlist"]["items"].as_array().unwrap().len(), 2, "{added}");
    assert_eq!(added["already_in"], 1, "{added}");

    // Adding remix (different ISRC) keeps all 3 and reports already_in == 0 / null
    let (st, added_remix) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/items"),
        Some(serde_json::json!({ "uris": ["https://tidal.com/track/102"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{added_remix}");
    assert_eq!(added_remix["playlist"]["items"].as_array().unwrap().len(), 3);
    assert_eq!(added_remix["already_in"].as_u64().unwrap_or(0), 0);
}

#[tokio::test]
async fn restore_items_keeps_order_pins_local_tracks_and_reports_missing_library_track() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("local1.wav"), "Local One", None);
    write_wav(&music.join("local2.wav"), "Local Gone", None);
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs,
    );
    let app = router(s.clone());
    let (st, _) = call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (_, found) = call(&app, "GET", "/v1/library/tracks?limit=10", None).await;
    let tracks = found["tracks"].as_array().unwrap();
    let local1 = tracks.iter().find(|t| t["title"] == "Local One").unwrap()["id"]
        .as_i64()
        .unwrap();
    let local2 = tracks.iter().find(|t| t["title"] == "Local Gone").unwrap()["id"]
        .as_i64()
        .unwrap();
    let u1 = format!("https://musicbrainz.org/recording/{MB}");
    let u2 = "https://tidal.com/track/202".to_string();
    let u3 = format!("https://musicbrainz.org/recording/{MB2}");
    let u4 = "https://example.com/notes".to_string();
    let (st, made) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Restore Mix",
            "uris": [&u1, &u2, &u3, &u4],
            "track_ids": [local1, local2],
            "sources": [null, { "service": "tidal", "uri": "https://tidal.com/track/202" }, null, null],
            "public": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{made}");
    let id = made["summary"]["id"].as_str().unwrap().to_string();
    let orig_item1 = made["playlist"]["items"][0].clone();
    let orig_item3 = made["playlist"]["items"][2].clone();

    // Remove index 2 then index 0 (multi-select order), and remove local1 and local2.
    assert_eq!(
        call(&app, "DELETE", &format!("/v1/playlists/{id}/items/2"), None)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        call(&app, "DELETE", &format!("/v1/playlists/{id}/items/0"), None)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        call(&app, "DELETE", &format!("/v1/playlists/{id}/local/1"), None)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        call(&app, "DELETE", &format!("/v1/playlists/{id}/local/0"), None)
            .await
            .0,
        StatusCode::OK
    );

    // Delete local2 from library meanwhile so it cannot be put back.
    assert_eq!(
        call(&app, "DELETE", &format!("/v1/library/tracks/{local2}"), None)
            .await
            .0,
        StatusCode::NO_CONTENT
    );

    // Pin u2 too before restore so we verify pin preservation on restored items AND untouched items.
    assert_eq!(
        call(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/items/0/source"),
            Some(serde_json::json!({ "service": "tidal", "uri": "https://tidal.com/track/202" })),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Restore u1 (idx 0), u3 (idx 2, with pin), local1 (idx 0), local2 (idx 1, deleted from library) in ONE call.
    let pin_u3 = serde_json::json!({ "service": "qobuz", "uri": "https://open.qobuz.com/track/777" });
    let restore_body = serde_json::json!({
        "op_id": "op-restore-1",
        "items": [
            { "index": 2, "uri": u3, "added_at": orig_item3["added_at"], "source": pin_u3, "after_copies": 0 },
            { "index": 0, "uri": u1, "added_at": orig_item1["added_at"], "after_copies": 0 }
        ],
        "local": [
            { "index": 0, "track_id": local1, "after_copies": 0 },
            { "index": 1, "track_id": local2, "after_copies": 0 }
        ]
    });
    let (st, res) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/items/restore"),
        Some(restore_body.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{res}");
    assert_eq!(res["restored"], 3, "{res}");
    assert_eq!(res["already_present"], 0, "{res}");
    assert_eq!(res["failed"].as_array().unwrap().len(), 1, "{res}");
    assert_eq!(res["failed"][0]["kind"], "local");
    assert_eq!(res["failed"][0]["track_id"], local2);

    let uris: Vec<&str> = res["playlist"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| it["uri"].as_str().unwrap())
        .collect();
    assert_eq!(uris, vec![u1.as_str(), u2.as_str(), u3.as_str(), u4.as_str()]);
    assert_eq!(res["playlist"]["items"][2]["source"], pin_u3);
    assert_eq!(res["playlist"]["items"][0]["added_at"], orig_item1["added_at"]);
    assert_eq!(res["local_tracks"].as_array().unwrap().len(), 1);
    assert_eq!(res["local_tracks"][0]["id"], local1);

    // Repeating same op_id (lost response retry) returns cached result without duplicating.
    let (st2, res2) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/items/restore"),
        Some(restore_body),
    )
    .await;
    assert_eq!(st2, StatusCode::OK, "{res2}");
    assert_eq!(res2["playlist"]["items"].as_array().unwrap().len(), 4);

    // Missing collection returns 404.
    let (st404, _) = call(
        &app,
        "POST",
        "/v1/playlists/0000000000000/items/restore",
        Some(serde_json::json!({ "items": [{ "index": 0, "uri": u1 }] })),
    )
    .await;
    assert_eq!(st404, StatusCode::NOT_FOUND);
}

async fn wait_for_scan_done(s: &NodeState) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    while s.is_scanning() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "library scan did not finish within 30s"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn batch_remove_local_checks_index_and_track_id_under_lock() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("la.wav"), "Local A", None);
    write_wav(&music.join("lb.wav"), "Local B", None);
    write_wav(&music.join("lc.wav"), "Local C", None);
    write_wav(&music.join("ld.wav"), "Local D", None);
    write_wav(&music.join("le.wav"), "Local E", None);
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs,
    );
    let app = router(s.clone());
    let (st, _) = call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    wait_for_scan_done(&s).await;
    let (_, found) = call(&app, "GET", "/v1/library/tracks?limit=10", None).await;
    let tracks = found["tracks"].as_array().unwrap();
    let tid = |title: &str| -> i64 {
        tracks.iter().find(|t| t["title"] == title).unwrap()["id"]
            .as_i64()
            .unwrap()
    };
    let (a_id, b_id, c_id, d_id, e_id) = (
        tid("Local A"),
        tid("Local B"),
        tid("Local C"),
        tid("Local D"),
        tid("Local E"),
    );

    // 1. Concurrent edit between selecting [B(1), D(3)] and pressing Remove:
    //    another device removes A(0), leaving [B, C, D, E]. The atomic batch call MUST fail 409
    //    and preserve C untouched (no blind index-based delete).
    let (st, made) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Concurrent Local",
            "track_ids": [a_id, b_id, c_id, d_id, e_id],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{made}");
    let id1 = made["summary"]["id"].as_str().unwrap().to_string();
    let hash1 = made["local_list_hash"].as_str().unwrap().to_string();

    assert_eq!(
        call(&app, "DELETE", &format!("/v1/playlists/{id1}/local/0"), None)
            .await
            .0,
        StatusCode::OK
    );

    let (st_conflict, conflict_body) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id1}/local/remove"),
        Some(serde_json::json!({
            "list_hash": hash1,
            "items": [
                { "index": 3, "track_id": d_id },
                { "index": 1, "track_id": b_id }
            ]
        })),
    )
    .await;
    assert_eq!(st_conflict, StatusCode::CONFLICT, "{conflict_body}");
    let (_, after_conflict) = call(&app, "GET", &format!("/v1/playlists/{id1}"), None).await;
    let remaining_ids: Vec<i64> = after_conflict["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(remaining_ids, vec![b_id, c_id, d_id, e_id]);

    // Tail addition on another device while indices 0..1 are unchanged still triggers 409 via list_hash.
    let stale_before_append = after_conflict["local_list_hash"].as_str().unwrap().to_string();
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("/v1/playlists/{id1}/items"),
            Some(serde_json::json!({ "track_ids": [a_id] })),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st_tail_conflict, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id1}/local/remove"),
        Some(serde_json::json!({
            "list_hash": stale_before_append,
            "items": [{ "index": 0, "track_id": b_id }]
        })),
    )
    .await;
    assert_eq!(st_tail_conflict, StatusCode::CONFLICT);
    let (_, after_tail) = call(&app, "GET", &format!("/v1/playlists/{id1}"), None).await;
    let after_tail_ids: Vec<i64> = after_tail["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(after_tail_ids, vec![b_id, c_id, d_id, e_id, a_id]);

    let after_tail_hash = after_tail["local_list_hash"].as_str().unwrap().to_string();

    // 2. Empty items, missing list_hash, duplicate index, missing collection validation.
    let (st_empty, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id1}/local/remove"),
        Some(serde_json::json!({ "list_hash": after_tail_hash, "items": [] })),
    )
    .await;
    assert_eq!(st_empty, StatusCode::BAD_REQUEST);

    let (st_missing_hash, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id1}/local/remove"),
        Some(serde_json::json!({
            "items": [{ "index": 0, "track_id": b_id }]
        })),
    )
    .await;
    assert_eq!(st_missing_hash, StatusCode::BAD_REQUEST);

    let (st_dup_idx, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id1}/local/remove"),
        Some(serde_json::json!({
            "list_hash": after_tail_hash,
            "items": [
                { "index": 0, "track_id": b_id },
                { "index": 0, "track_id": b_id }
            ]
        })),
    )
    .await;
    assert_eq!(st_dup_idx, StatusCode::BAD_REQUEST);

    let (st_missing, _) = call(
        &app,
        "POST",
        "/v1/playlists/0000000000000/local/remove",
        Some(serde_json::json!({
            "list_hash": "af63af4c8601a015",
            "items": [{ "index": 0, "track_id": b_id }]
        })),
    )
    .await;
    assert_eq!(st_missing, StatusCode::NOT_FOUND);

    // 3. Duplicate local songs [B, B, E]: select copy at index 1 and E at index 2 via
    //    /v1/collections/{id}/local/remove alias, verify list_hash conflict on retry and Undo restore.
    let (st, made2) = call(
        &app,
        "POST",
        "/v1/collections",
        Some(serde_json::json!({
            "name": "Duplicate Local",
            "track_ids": [b_id, b_id, e_id],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{made2}");
    let id2 = made2["summary"]["id"].as_str().unwrap().to_string();
    let hash2 = made2["local_list_hash"].as_str().unwrap().to_string();

    let batch_body = serde_json::json!({
        "list_hash": hash2,
        "items": [
            { "index": 1, "track_id": b_id },
            { "index": 2, "track_id": e_id }
        ]
    });
    let (st_rm, rm_res) = call(
        &app,
        "POST",
        &format!("/v1/collections/{id2}/local/remove"),
        Some(batch_body.clone()),
    )
    .await;
    assert_eq!(st_rm, StatusCode::OK, "{rm_res}");
    let left_ids: Vec<i64> = rm_res["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(left_ids, vec![b_id]);
    let removed = rm_res["removed"].as_array().unwrap();
    assert_eq!(removed.len(), 2, "{rm_res}");
    let rm_b = removed.iter().find(|x| x["index"] == 1).unwrap();
    assert_eq!(rm_b["track_id"], b_id);
    assert_eq!(rm_b["after_copies"], 1);
    assert_eq!(rm_b["title"], "Local B");
    let rm_e = removed.iter().find(|x| x["index"] == 2).unwrap();
    assert_eq!(rm_e["track_id"], e_id);
    assert_eq!(rm_e["after_copies"], 0);
    assert_eq!(rm_e["title"], "Local E");

    // Repeating the same request against the now-changed list [B] returns 409 and removes nothing.
    let (st_retry, _) = call(
        &app,
        "POST",
        &format!("/v1/collections/{id2}/local/remove"),
        Some(batch_body),
    )
    .await;
    assert_eq!(st_retry, StatusCode::CONFLICT);
    let (_, after_retry) = call(&app, "GET", &format!("/v1/playlists/{id2}"), None).await;
    let after_retry_ids: Vec<i64> = after_retry["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(after_retry_ids, vec![b_id]);

    // Same indices with the updated list_hash still fail 409 when index 1 is out of range.
    let hash2_after_retry = after_retry["local_list_hash"].as_str().unwrap().to_string();
    let (st_stale, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id2}/local/remove"),
        Some(serde_json::json!({
            "list_hash": hash2_after_retry,
            "items": [{ "index": 1, "track_id": b_id }]
        })),
    )
    .await;
    assert_eq!(st_stale, StatusCode::CONFLICT);

    // Undo using `removed` entries restores both duplicate B and E accurately.
    let restore_local: Vec<serde_json::Value> = removed
        .iter()
        .map(|r| {
            serde_json::json!({
                "index": r["index"],
                "track_id": r["track_id"],
                "after_copies": r["after_copies"],
            })
        })
        .collect();
    let (st_undo, undo_res) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id2}/items/restore"),
        Some(serde_json::json!({ "local": restore_local })),
    )
    .await;
    assert_eq!(st_undo, StatusCode::OK, "{undo_res}");
    assert_eq!(undo_res["restored"], 2, "{undo_res}");
    let restored_ids: Vec<i64> = undo_res["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(restored_ids, vec![b_id, b_id, e_id]);

    let hash2_restored = undo_res["local_list_hash"].as_str().unwrap().to_string();

    // 4. Out-of-range index -> 409 Conflict; deleted collection -> 404 Not Found.
    let (st_oob, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id2}/local/remove"),
        Some(serde_json::json!({
            "list_hash": hash2_restored,
            "items": [{ "index": 99, "track_id": b_id }]
        })),
    )
    .await;
    assert_eq!(st_oob, StatusCode::CONFLICT);

    // Deleting the collection makes any list_hash return 404 Not Found.
    let (st_del_col, _) = call(&app, "DELETE", &format!("/v1/playlists/{id2}"), None).await;
    assert_eq!(st_del_col, StatusCode::NO_CONTENT);
    let (st_after_del, _) = call(
        &app,
        "POST",
        &format!("/v1/collections/{id2}/local/remove"),
        Some(serde_json::json!({
            "list_hash": hash2_restored,
            "items": [
                { "index": 1, "track_id": b_id },
                { "index": 2, "track_id": e_id }
            ]
        })),
    )
    .await;
    assert_eq!(st_after_del, StatusCode::NOT_FOUND);

    // 5. Concurrent identical requests on duplicate tracks [B, B] serialize under library lock:
    //    exactly 1 succeeds and deletes 1 copy; the other sees the updated list and returns 409.
    let (st, made3) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Concurrent Hash Dup",
            "track_ids": [b_id, b_id],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{made3}");
    let id3 = made3["summary"]["id"].as_str().unwrap().to_string();
    let hash3 = made3["local_list_hash"].as_str().unwrap().to_string();
    let conc_body = serde_json::json!({
        "list_hash": hash3,
        "items": [{ "index": 0, "track_id": b_id }]
    });
    let conc_path = format!("/v1/playlists/{id3}/local/remove");
    let ((st_a, res_a), (st_b, res_b)) = tokio::join!(
        call(&app, "POST", &conc_path, Some(conc_body.clone())),
        call(&app, "POST", &conc_path, Some(conc_body)),
    );
    let mut statuses = vec![st_a, st_b];
    statuses.sort_by_key(|s| s.as_u16());
    assert_eq!(
        statuses,
        vec![StatusCode::OK, StatusCode::CONFLICT],
        "{res_a} / {res_b}"
    );
    let (_, after_conc) = call(&app, "GET", &format!("/v1/playlists/{id3}"), None).await;
    let conc_left: Vec<i64> = after_conc["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(conc_left, vec![b_id]);
}

#[tokio::test]
async fn batch_remove_local_rejects_stale_list_hash_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("la.wav"), "Local A", None);
    let db = dir.path().join("lib.sqlite");
    let make_settings = || NodeSettings {
        name: "t".into(),
        version: "0".into(),
        db_path: db.clone(),
        scan_folders: vec![music.clone()],
        art_dir: dir.path().join("art"),
        mirror_dir: dir.path().join("homeserver"),
        pipeline: PipelineConfig::default(),
        token: None,
        subsonic_user: "pubky".into(),
        pubky: Default::default(),
        public_url: "http://127.0.0.1:7788".into(),
        upnp: false,
        cast: false,
        slimproto_port: 0,
        session_secret_path: None,
        tidal: Default::default(),
        spotify: Default::default(),
        acoustid_key: String::new(),
        jamendo: Default::default(),
    };
    let outputs1 = OutputRegistry::new();
    outputs1.register(Arc::new(NullOutput::new()));
    let s1 = NodeState::new(make_settings(), Library::open(&db).unwrap(), outputs1);
    let app1 = router(s1.clone());

    let (st, _) = call(&app1, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    wait_for_scan_done(&s1).await;
    let (_, found) = call(&app1, "GET", "/v1/library/tracks?limit=10", None).await;
    let a_id = found["tracks"][0]["id"].as_i64().unwrap();
    assert_eq!(a_id, 1);

    // Collection starts with [A, A]
    let (st_made, made) = call(
        &app1,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Duplicate Restart",
            "track_ids": [a_id, a_id],
        })),
    )
    .await;
    assert_eq!(st_made, StatusCode::OK, "{made}");
    let id = made["summary"]["id"].as_str().unwrap().to_string();
    assert_eq!(made["local_list_hash"], "457630181827eb73");

    let req_body = serde_json::json!({
        "list_hash": "457630181827eb73",
        "items": [{ "index": 0, "track_id": a_id }],
    });
    let path = format!("/v1/playlists/{id}/local/remove");
    let (st_rm, rm_res) = call(&app1, "POST", &path, Some(req_body.clone())).await;
    assert_eq!(st_rm, StatusCode::OK, "{rm_res}");
    assert_eq!(rm_res["local_tracks"].as_array().unwrap().len(), 1);

    // Simulate lost response + node restart on the same SQLite database.
    drop(app1);
    drop(s1);
    let outputs2 = OutputRegistry::new();
    outputs2.register(Arc::new(NullOutput::new()));
    let s2 = NodeState::new(make_settings(), Library::open(&db).unwrap(), outputs2);
    let app2 = router(s2);

    // Retrying the identical request after restart must return 409 and leave one A intact.
    let (st_retry, retry_body) = call(&app2, "POST", &path, Some(req_body)).await;
    assert_eq!(st_retry, StatusCode::CONFLICT, "{retry_body}");

    let (_, after) = call(&app2, "GET", &format!("/v1/playlists/{id}"), None).await;
    let remaining_ids: Vec<i64> = after["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(remaining_ids, vec![a_id]);

    let (st_info, info) = call(&app2, "GET", "/v1/info", None).await;
    assert_eq!(st_info, StatusCode::OK);
    assert_eq!(
        info["local_batch_remove"], true,
        "node advertises local_batch_remove capability: {info}"
    );
}

#[tokio::test]
async fn batch_remove_local_ignores_deleted_library_tracks() {
    let dir = tempfile::tempdir().unwrap();
    let music_a = dir.path().join("music_a");
    let music_bc = dir.path().join("music_bc");
    std::fs::create_dir(&music_a).unwrap();
    std::fs::create_dir(&music_bc).unwrap();
    write_wav(&music_a.join("la.wav"), "Local A", None);
    write_wav(&music_bc.join("lb.wav"), "Local B", None);
    write_wav(&music_bc.join("lc.wav"), "Local C", None);
    let db = dir.path().join("lib.sqlite");
    let outputs = OutputRegistry::new();
    outputs.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music_a.clone(), music_bc.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs,
    );
    let app = router(s.clone());
    let (st, _) = call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    wait_for_scan_done(&s).await;
    drop(app);
    drop(s);

    // Pin deterministic IDs 101, 102, 103 in SQLite so fixed FNV-1a vectors can be verified without
    // reading GET /playlists/{id} after remove_folder.
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        for (title, new_id) in [("Local A", 101_i64), ("Local B", 102_i64), ("Local C", 103_i64)] {
            let old_id: i64 = conn
                .query_row("SELECT id FROM tracks WHERE title = ?1", [title], |r| r.get(0))
                .unwrap();
            conn.execute("UPDATE tracks SET id = ?1 WHERE id = ?2", [new_id, old_id])
                .unwrap();
            conn.execute(
                "UPDATE track_artists SET track_id = ?1 WHERE track_id = ?2",
                [new_id, old_id],
            )
            .unwrap();
            conn.execute(
                "UPDATE files SET track_id = ?1 WHERE track_id = ?2",
                [new_id, old_id],
            )
            .unwrap();
        }
    }

    let outputs2 = OutputRegistry::new();
    outputs2.register(Arc::new(NullOutput::new()));
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![music_a.clone(), music_bc.clone()],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal: Default::default(),
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        outputs2,
    );
    let app = router(s.clone());
    let (a_id, b_id, c_id) = (101_i64, 102_i64, 103_i64);

    let (st_made, made) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Deleted Local Id",
            "track_ids": [a_id, b_id, c_id],
        })),
    )
    .await;
    assert_eq!(st_made, StatusCode::OK, "{made}");
    let id = made["summary"]["id"].as_str().unwrap().to_string();
    assert_eq!(made["local_list_hash"], "f71ab9e06da56594");

    // Stale list_hash from before music_a was removed must return 409 rather than removing Local B.
    let stale_hash = "f71ab9e06da56594";

    // Remove folder music_a (via Library::remove_folder) so playlist.local.{id} still holds a_id
    // while live tracks are [Local B, Local C] (indices 0, 1).
    let (_, removed_tracks) = s.library.lock().unwrap().remove_folder(&music_a).unwrap();
    assert_eq!(removed_tracks, 1);

    let (st_stale, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/local/remove"),
        Some(serde_json::json!({
            "list_hash": stale_hash,
            "items": [{ "index": 0, "track_id": b_id }],
        })),
    )
    .await;
    assert_eq!(st_stale, StatusCode::CONFLICT);

    // Even before GET /playlists/{id} runs promote_local, batch removal filters out deleted a_id
    // so list_hash([102, 103]) and index 0 (102) succeed and leave only 103.
    let (st_rm, rm_res) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/local/remove"),
        Some(serde_json::json!({
            "list_hash": "78cc176004895590",
            "items": [{ "index": 0, "track_id": b_id }],
        })),
    )
    .await;
    assert_eq!(st_rm, StatusCode::OK, "{rm_res}");
    assert_eq!(rm_res["local_list_hash"], "4568ba18181c9895");
    let remaining_ids: Vec<i64> = rm_res["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(remaining_ids, vec![c_id]);
}

#[tokio::test]
async fn batch_remove_local_returns_hash_and_allows_unselected_large_track_id() {
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    write_wav(&music.join("big.wav"), "Local Big", None);
    write_wav(&music.join("small.wav"), "Local Small", None);
    let db = dir.path().join("lib.sqlite");
    let make_settings = || NodeSettings {
        name: "t".into(),
        version: "0".into(),
        db_path: db.clone(),
        scan_folders: vec![music.clone()],
        art_dir: dir.path().join("art"),
        mirror_dir: dir.path().join("homeserver"),
        pipeline: PipelineConfig::default(),
        token: None,
        subsonic_user: "pubky".into(),
        pubky: Default::default(),
        public_url: "http://127.0.0.1:7788".into(),
        upnp: false,
        cast: false,
        slimproto_port: 0,
        session_secret_path: None,
        tidal: Default::default(),
        spotify: Default::default(),
        acoustid_key: String::new(),
        jamendo: Default::default(),
    };
    let outputs1 = OutputRegistry::new();
    outputs1.register(Arc::new(NullOutput::new()));
    let s1 = NodeState::new(make_settings(), Library::open(&db).unwrap(), outputs1);
    let app1 = router(s1.clone());

    let (st, _) = call(&app1, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    wait_for_scan_done(&s1).await;
    drop(app1);
    drop(s1);

    let big_id: i64 = 9_007_199_254_740_993; // 2^53 + 1: JSON.parse rounds this to 9007199254740992
    let small_id: i64 = 102;
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        for (title, new_id) in [("Local Big", big_id), ("Local Small", small_id)] {
            let old_id: i64 = conn
                .query_row("SELECT id FROM tracks WHERE title = ?1", [title], |r| r.get(0))
                .unwrap();
            conn.execute("UPDATE tracks SET id = ?1 WHERE id = ?2", [new_id, old_id])
                .unwrap();
            conn.execute(
                "UPDATE track_artists SET track_id = ?1 WHERE track_id = ?2",
                [new_id, old_id],
            )
            .unwrap();
            conn.execute(
                "UPDATE files SET track_id = ?1 WHERE track_id = ?2",
                [new_id, old_id],
            )
            .unwrap();
        }
    }

    let outputs2 = OutputRegistry::new();
    outputs2.register(Arc::new(NullOutput::new()));
    let s2 = NodeState::new(make_settings(), Library::open(&db).unwrap(), outputs2);
    let app = router(s2);

    let (st_made, made) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Large Unselected Id",
            "track_ids": [big_id, small_id],
        })),
    )
    .await;
    assert_eq!(st_made, StatusCode::OK, "{made}");
    let id = made["summary"]["id"].as_str().unwrap().to_string();

    let (_, detail) = call(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
    let list_hash = detail["local_list_hash"]
        .as_str()
        .expect("PlaylistDetail includes local_list_hash")
        .to_string();
    assert_eq!(list_hash, "511d7f25fd93b14c");

    // Recomputing the hash from JS-rounded 9007199254740992 yields 41127132d80b6467 -> 409.
    let (st_rounded, _) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/local/remove"),
        Some(serde_json::json!({
            "list_hash": "41127132d80b6467",
            "items": [{ "index": 1, "track_id": small_id }],
        })),
    )
    .await;
    assert_eq!(st_rounded, StatusCode::CONFLICT);

    // Passing the node's opaque local_list_hash unchanged succeeds for small selected ID 102.
    let (st_ok, rm_res) = call(
        &app,
        "POST",
        &format!("/v1/playlists/{id}/local/remove"),
        Some(serde_json::json!({
            "list_hash": list_hash,
            "items": [{ "index": 1, "track_id": small_id }],
        })),
    )
    .await;
    assert_eq!(st_ok, StatusCode::OK, "{rm_res}");
    assert_eq!(rm_res["local_list_hash"], "b28c40e58db1a4f1");
    let remaining_ids: Vec<i64> = rm_res["local_tracks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert_eq!(remaining_ids, vec![big_id]);
}
