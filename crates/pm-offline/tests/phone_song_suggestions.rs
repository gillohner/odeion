//! Phone-mode collection song suggestions with Pinakes + Nexus tagger-name resolution,
//! `also_on` local matching, and cached streaming metadata.

use axum::http::{Method, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use pm_offline::phone::{data, Config, Phone, TidalConf};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

async fn call_json(
    http: &reqwest::Client,
    base: &str,
    key: &str,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = http
        .request(method, format!("{base}{path}"))
        .header("authorization", format!("Bearer {key}"));
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

#[tokio::test]
async fn phone_playlist_suggestions_resolve_network_tagger_names_and_also_on() {
    let seed_uri = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
    let seed2_uri = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
    let net_card_mb = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";
    let net_card_tidal = "https://listen.tidal.com/track/7777";
    let net_card_local_also = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
    let local_canon = "https://musicbrainz.org/recording/55555555-5555-4555-8555-555555555555";
    let ana_key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    let viewer_key = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";

    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    std_listener.set_nonblocking(true).unwrap();
    let mock_addr = std_listener.local_addr().unwrap();
    let mock_base = format!("http://{mock_addr}");
    let seen_resource_uris: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_resource_uris_srv = seen_resource_uris.clone();

    tokio::spawn(async move {
        let app = Router::new()
            .route(
                "/v0/stream/resources/by_ids",
                post(move |Json(body): Json<Value>| {
                    let seen = seen_resource_uris_srv.clone();
                    async move {
                        if let Some(arr) = body["uris"].as_array() {
                            let mut g = seen.lock().unwrap();
                            for u in arr {
                                if let Some(s) = u.as_str() {
                                    g.push(s.to_string());
                                }
                            }
                        }
                        Json(json!([
                            {
                                "resource": { "id": "r1", "uri": seed_uri },
                                "tags": [{ "label": "dub", "taggers": [ana_key], "taggers_count": 1 }]
                            },
                            {
                                "resource": { "id": "r2", "uri": seed2_uri },
                                "tags": [{ "label": "dub", "taggers": [ana_key], "taggers_count": 1 }]
                            },
                            {
                                "resource": { "id": "r3", "uri": net_card_mb },
                                "tags": [{ "label": "dub", "taggers": [ana_key], "taggers_count": 1 }]
                            },
                            {
                                "resource": { "id": "r4", "uri": net_card_local_also },
                                "tags": [{ "label": "dub", "taggers": [ana_key], "taggers_count": 1 }]
                            }
                        ]))
                    }
                }),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(move || async move {
                    Json(json!([
                        {
                            "details": { "id": ana_key, "name": "Ana" },
                            "counts": { "tags": 1, "posts": 0, "replies": 0, "following": 0, "followers": 1, "friends": 0, "bookmarks": 0 },
                            "relationship": { "following": true, "followed_by": false }
                        }
                    ]))
                }),
            )
            .route(
                "/v1/user/{id}/reach-set",
                get(move || async move { Json(json!({ "authors": [ana_key] })) }),
            )
            .route(
                "/v1/search",
                get(move || async move {
                    Json(json!({
                        "items": [
                            {
                                "id": "card-stream",
                                "uri": net_card_mb,
                                "type": "MusicRecording",
                                "name": "Network Dub",
                                "artist": "Net Artist",
                                "site": "MusicBrainz",
                                "also_on": [{ "uri": net_card_tidal, "site": "TIDAL" }]
                            },
                            {
                                "id": "card-local",
                                "uri": net_card_local_also,
                                "type": "MusicRecording",
                                "name": "Pinakes Alias",
                                "artist": "Phone Artist",
                                "site": "MusicBrainz",
                                "also_on": [
                                    { "uri": local_canon, "site": "MusicBrainz" },
                                    { "uri": "https://listen.tidal.com/track/5555", "site": "TIDAL" },
                                    { "uri": "https://open.qobuz.com/track/6666", "site": "Qobuz" }
                                ]
                            }
                        ]
                    }))
                }),
            )
            .fallback(|| async { StatusCode::NOT_FOUND });
        let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
        let _ = axum::serve(listener, app).await;
    });
    data::set_discovery_urls_for_test(&mock_base, &mock_base);

    let dir = tempfile::tempdir().unwrap();
    let music_dir = dir.path().join("music");
    std::fs::create_dir_all(&music_dir).unwrap();
    let song_json = |id: i64, title: &str, artist: &str, album: &str, canon: &str, dur: u64| {
        json!({
            "id": id,
            "file": format!("{id}-t.flac"),
            "title": title,
            "artists": [artist],
            "album": album,
            "album_artist": artist,
            "year": 2023,
            "duration_ms": dur,
            "container": "flac",
            "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
            "bytes": 1000,
            "canonical": canon,
        })
    };
    std::fs::write(
        music_dir.join("songs.json"),
        serde_json::to_vec(&vec![
            song_json(1, "Seed One", "Seed Artist", "Seed Album", seed_uri, 200_000),
            song_json(2, "Seed Two", "Seed Artist", "Seed Album", seed2_uri, 210_000),
            song_json(
                3,
                "Local Via Also On",
                "Phone Artist",
                "Phone Album",
                local_canon,
                222_000,
            ),
            json!({
                "id": 4,
                "file": "4-t.flac",
                "title": "Unmatched Seed",
                "artists": ["Local Only"],
                "album": "Local Album",
                "album_artist": "Local Only",
                "year": 2023,
                "duration_ms": 180_000,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1000,
                "canonical": null
            }),
        ])
        .unwrap(),
    )
    .unwrap();

    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: Some(viewer_key.into()),
        tidal: TidalConf::default(),
    })
    .unwrap();

    let sess: pm_sources::tidal::full::Session = serde_json::from_value(json!({
        "access_token": "tok",
        "refresh_token": "ref",
        "expires_at": pm_sources::now_unix() + 3600,
        "user_id": "u1",
        "country": "GB",
    }))
    .unwrap();
    pm_sources::tidal::full::update(phone.store().as_ref(), |st| {
        st.enabled = true;
        st.session = Some(sess);
    });

    let key = phone.key().to_string();
    let (addr, _task) = pm_offline::phone::serve(phone).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    let (st, created) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({
            "name": "Net Dubs",
            "uris": [seed_uri, seed2_uri]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "create playlist: {created}");
    let pl_id = created["summary"]["id"].as_str().unwrap();

    // Inject a legacy `track:4` item directly into `data.json` (`POST /v1/playlists` rejects
    // songs without MBID/ISRC and stores canonical URLs) to verify `track:` URIs are filtered
    // before calling Nexus `resources/by_ids`.
    let data_path = dir.path().join("data.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
    stored["playlists"][pl_id]["playlist"]["items"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "uri": "track:4", "added_at": 1 }));
    std::fs::write(&data_path, serde_json::to_vec(&stored).unwrap()).unwrap();

    let (st, body) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{pl_id}/suggestions"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "suggestions HTTP status: {body}");
    let items = body["items"].as_array().unwrap();

    let stream_hit = items
        .iter()
        .find(|x| x["title"].as_str() == Some("Network Dub"))
        .unwrap_or_else(|| panic!("missing Network Dub in {body}"));
    assert_eq!(
        stream_hit["reason"].as_str(),
        Some("#dub by Ana, like 2 songs here"),
        "network tagger name must appear in reason: {stream_hit}"
    );

    let local_hit = items
        .iter()
        .find(|x| x["title"].as_str() == Some("Local Via Also On"))
        .unwrap_or_else(|| panic!("missing Local Via Also On via also_on in {body}"));
    assert_eq!(local_hit["track_id"].as_i64(), Some(3));
    assert_eq!(local_hit["plays_from"].as_str(), Some("library"));
    assert_eq!(
        local_hit["reason"].as_str(),
        Some("#dub by Ana, like 2 songs here")
    );
    {
        let sent_uris = seen_resource_uris.lock().unwrap();
        assert!(
            !sent_uris
                .iter()
                .any(|u| u.starts_with("track:") || u.starts_with("library:")),
            "internal track URIs must not be sent to Nexus resources/by_ids: {sent_uris:?}"
        );
    }

    // Dismissing `net_card_local_also` must hide local song 3 (`Local Via Also On`) even though
    // `card.also_on` mapped it to a different canonical URL and title.
    let (dst, dbody) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{pl_id}/suggestions/dismiss"),
        Some(json!({ "uri": net_card_local_also })),
    )
    .await;
    assert_eq!(dst, StatusCode::OK, "dismiss card.uri: {dbody}");
    let (st_after_dismiss, after_dismiss) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{pl_id}/suggestions"),
        None,
    )
    .await;
    assert_eq!(st_after_dismiss, StatusCode::OK);
    assert!(
        !after_dismiss["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["track_id"].as_i64() == Some(3) || x["title"].as_str() == Some("Local Via Also On")),
        "dismissed card.uri must stay excluded when mapped via also_on to local song: {after_dismiss}"
    );

    // Having `net_card_local_also` already in the collection must also exclude local song 3.
    let (st2, created2) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({
            "name": "Already Has Alias",
            "uris": [seed_uri, net_card_local_also]
        })),
    )
    .await;
    assert_eq!(st2, StatusCode::OK, "create pl2: {created2}");
    let pl2_id = created2["summary"]["id"].as_str().unwrap();
    let (st_pl2, body_pl2) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{pl2_id}/suggestions"),
        None,
    )
    .await;
    assert_eq!(st_pl2, StatusCode::OK);
    assert!(
        !body_pl2["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["track_id"].as_i64() == Some(3) || x["title"].as_str() == Some("Local Via Also On")),
        "collection already containing card.uri must exclude local song mapped via also_on: {body_pl2}"
    );

    // Dismissing a streaming link inside `card.also_on` (even using an alternate host path like
    // tidal.com/browse/track/5555 while local.is_some()) must exclude the card too, as must
    // dismissing `card-stream`'s alternate TIDAL URL.
    let (st3, created3) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({
            "name": "Third Crate",
            "uris": [seed_uri, seed2_uri]
        })),
    )
    .await;
    assert_eq!(st3, StatusCode::OK, "create pl3: {created3}");
    let pl3_id = created3["summary"]["id"].as_str().unwrap();
    let (dst_also, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{pl3_id}/suggestions/dismiss"),
        Some(json!({ "uri": "https://tidal.com/browse/track/5555" })),
    )
    .await;
    assert_eq!(dst_also, StatusCode::OK);
    let (dst_stream_alt, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{pl3_id}/suggestions/dismiss"),
        Some(json!({ "uri": "https://tidal.com/browse/track/7777" })),
    )
    .await;
    assert_eq!(dst_stream_alt, StatusCode::OK);
    let (st_pl3, body_pl3) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{pl3_id}/suggestions"),
        None,
    )
    .await;
    assert_eq!(st_pl3, StatusCode::OK);
    assert!(
        !body_pl3["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["track_id"].as_i64() == Some(3)
                || x["title"].as_str() == Some("Local Via Also On")
                || x["title"].as_str() == Some("Network Dub")),
        "dismissing any compat_also_on link or alternate service URL must exclude the card: {body_pl3}"
    );

    // Dismissing a stream URI (`qobuz:track:6666`) must also exclude a card carrying
    // `https://open.qobuz.com/track/6666` in `compat_also_on`.
    let (st4, created4) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({
            "name": "Qobuz Stream Dismiss",
            "uris": [seed_uri, seed2_uri]
        })),
    )
    .await;
    assert_eq!(st4, StatusCode::OK, "create pl4: {created4}");
    let pl4_id = created4["summary"]["id"].as_str().unwrap();
    let (dst_qobuz, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{pl4_id}/suggestions/dismiss"),
        Some(json!({ "uri": "qobuz:track:6666" })),
    )
    .await;
    assert_eq!(dst_qobuz, StatusCode::OK);
    let (st_pl4, body_pl4) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{pl4_id}/suggestions"),
        None,
    )
    .await;
    assert_eq!(st_pl4, StatusCode::OK);
    assert!(
        !body_pl4["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["track_id"].as_i64() == Some(3) || x["title"].as_str() == Some("Local Via Also On")),
        "dismissing qobuz:track:6666 must exclude open.qobuz.com/track/6666 in compat_also_on: {body_pl4}"
    );
}
