//! Per-person streaming service list, search, items, artists, libraries, and TIDAL Discover
//! for listeners, isolated from owner servers, sign-ins, and `SourcePolicy::Node`.

mod personal_fake;

use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use personal_fake::*;
use pm_api::accounts::Who;
use pm_api::router;
use pm_library::Library;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

fn set_tidal_user(lib: &Library, who: &Who, tok: &str, uid: &str) {
    who.put(
        lib,
        "tidal.user",
        Some(
            &serde_json::json!({
                "access_token": tok,
                "expires_at": 9_999_999_999i64,
                "user_id": uid,
                "country": "US",
                "scope": "r_usr"
            })
            .to_string(),
        ),
    )
    .unwrap();
}

fn set_tidal_unofficial(lib: &Library, who: &Who, tok: &str, uid: &str) {
    who.put(
        lib,
        "tidal.unofficial",
        Some(
            &serde_json::json!({
                "enabled": true,
                "quality": "max",
                "session": {
                    "access_token": tok,
                    "expires_at": 9_999_999_999i64,
                    "user_id": uid,
                    "country": "US"
                }
            })
            .to_string(),
        ),
    )
    .unwrap();
}

#[tokio::test]
async fn listener_sources_list_hides_owner_services_and_owner_signins() {
    let dir = tempfile::tempdir().unwrap();
    let (s, _fake, ann, bo) = node(dir.path());
    {
        let lib = s.library.lock().unwrap();
        // Owner configures TIDAL unofficial, Plex, Subsonic, and Node policy
        set_tidal_unofficial(&lib, &Who::Owner, "owner-tidal-tok", "owner-uid");
        lib.set_setting(
            "plex.server",
            &serde_json::json!({"url": "https://secret-owner-plex.local:32400", "token": "secret"})
                .to_string(),
        )
        .unwrap();
        lib.set_setting(
            "subsonic.server",
            &serde_json::json!({"url": "https://secret-navidrome.local", "user": "owner"}).to_string(),
        )
        .unwrap();
        lib.set_setting(pm_api::accounts::SOURCE_POLICY_KEY, "node")
            .unwrap();
        // Ann signs into HER own TIDAL; Bo does NOT sign into any service
        set_tidal_unofficial(&lib, &Who::Listener(ANN.into()), "ann-tidal-tok", "ann-uid");
    }
    let app = router(s.clone());

    let (st, owner_sources) = call(&app, OWNER, "GET", "/v1/sources", None).await;
    assert_eq!(st, StatusCode::OK, "owner sources: {owner_sources}");
    let owner_ids: HashSet<&str> = owner_sources
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["id"].as_str())
        .collect();
    for secret in ["plex", "subsonic", "jellyfin", "podcasts", "radio", "youtube"] {
        assert!(owner_ids.contains(secret), "owner should see {secret}");
    }

    let (st, ann_sources) = call(&app, &ann, "GET", "/v1/sources", None).await;
    assert_eq!(st, StatusCode::OK, "ann sources: {ann_sources}");
    let ann_rows = ann_sources.as_array().unwrap();
    let ann_ids: Vec<&str> = ann_rows.iter().filter_map(|r| r["id"].as_str()).collect();
    for forbidden in [
        "plex",
        "subsonic",
        "jellyfin",
        "podcasts",
        "radio",
        "audiobookshelf",
        "bandcamp",
        "soundcloud",
        "youtube",
    ] {
        assert!(
            !ann_ids.contains(&forbidden),
            "listener must never see owner source {forbidden}: {ann_ids:?}"
        );
    }
    for allowed in [
        "archive", "audius", "deezer", "jamendo", "tidal", "qobuz", "spotify",
    ] {
        assert!(
            ann_ids.contains(&allowed),
            "listener should see {allowed}: {ann_ids:?}"
        );
    }
    assert!(!ann_sources.to_string().contains("secret-owner-plex"));
    assert!(!ann_sources.to_string().contains("secret-navidrome"));

    // Ann has her own TIDAL -> ready; Bo has no TIDAL -> NOT ready even under SourcePolicy::Node!
    let ann_tidal = ann_rows.iter().find(|r| r["id"] == "tidal").unwrap();
    assert_eq!(ann_tidal["status"], "ready", "ann tidal: {ann_tidal}");

    let (st, bo_sources) = call(&app, &bo, "GET", "/v1/sources", None).await;
    assert_eq!(st, StatusCode::OK, "bo sources: {bo_sources}");
    let bo_tidal = bo_sources
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "tidal")
        .unwrap();
    assert_ne!(
        bo_tidal["status"], "ready",
        "owner TIDAL status must never leak to Bo even under SourcePolicy::Node: {bo_tidal}"
    );
    let bo_spotify = bo_sources
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "spotify")
        .unwrap();
    assert!(
        !bo_spotify["status"].as_str().unwrap().contains("Soloist plays"),
        "owner Soloist state must not leak: {bo_spotify}"
    );
}

#[tokio::test]
async fn listener_source_search_library_artist_item_and_owner_refusal_are_isolated() {
    let seen_tokens: Arc<Mutex<Vec<(String, String)>>> = Default::default();
    let seen_c = seen_tokens.clone();
    let tl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tidal_base = format!("http://127.0.0.1:{}", tl.local_addr().unwrap().port());
    let mock = Router::new()
        .route(
            "/v2/searchResults",
            get({
                let seen = seen_c.clone();
                move |headers: HeaderMap| {
                    let tok = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    seen.lock().unwrap().push(("v2_search".into(), tok.clone()));
                    let title = if tok.contains("ann") {
                        "Ann Search Track"
                    } else if tok.contains("bo") {
                        "Bo Search Track"
                    } else {
                        "Owner Search Track"
                    };
                    async move {
                        Json(serde_json::json!({
                            "data": [{"relationships": {"tracks": {"data": [{"id": "101", "type": "tracks"}]}}}],
                            "included": [{
                                "id": "101",
                                "type": "tracks",
                                "attributes": {"title": title, "duration": "PT3M0S"}
                            }]
                        }))
                    }
                }
            }),
        )
        .route(
            "/v2/artists",
            get({
                let seen = seen_c.clone();
                move |headers: HeaderMap| {
                    let tok = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    seen.lock().unwrap().push(("v2_artist".into(), tok.clone()));
                    async move {
                        Json(serde_json::json!({
                            "data": [{"id": "10", "type": "artists", "attributes": {"name": "Mock Artist"}}],
                            "included": []
                        }))
                    }
                }
            }),
        )
        .route(
            "/v2/artists/{id}/relationships/albums",
            get(|| async { Json(serde_json::json!({"data": [], "included": []})) }),
        )
        .route(
            "/v2/tracks",
            get({
                let seen = seen_c.clone();
                move |headers: HeaderMap| {
                    let tok = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    seen.lock().unwrap().push(("v2_tracks".into(), tok.clone()));
                    let title = if tok.contains("ann") {
                        "Ann Search Track"
                    } else if tok.contains("bo") {
                        "Bo Search Track"
                    } else {
                        "Owner Search Track"
                    };
                    async move {
                        Json(serde_json::json!({
                            "data": [{
                                "id": "101",
                                "type": "tracks",
                                "attributes": {"title": title, "duration": "PT3M0S"}
                            }],
                            "included": []
                        }))
                    }
                }
            }),
        )
        .route(
            "/v2/tracks/{id}",
            get({
                let seen = seen_c.clone();
                move |headers: HeaderMap| {
                    let tok = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    seen.lock().unwrap().push(("v2_track".into(), tok.clone()));
                    let title = if tok.contains("ann") { "Ann Item" } else { "Owner Item" };
                    async move {
                        Json(serde_json::json!({
                            "data": {"id": "1", "type": "tracks", "attributes": {"title": title, "duration": "PT3M0S"}},
                            "included": []
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/users/{uid}/favorites/tracks",
            get({
                let seen = seen_c.clone();
                move |axum::extract::Path(uid): axum::extract::Path<String>, headers: HeaderMap| {
                    let tok = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    seen.lock().unwrap().push((format!("v1_lib:{uid}"), tok.clone()));
                    let title = format!("Lib Track for {uid}");
                    async move {
                        Json(serde_json::json!({
                            "totalNumberOfItems": 1,
                            "items": [{"item": {
                                "id": 303,
                                "title": title,
                                "duration": 200,
                                "artist": {"name": "Lib Artist"},
                                "album": {"id": 404, "title": "Lib Album"}
                            }}]
                        }))
                    }
                }
            }),
        )
        .fallback(|| async { Json(serde_json::json!({"data": [], "included": [], "items": [], "rows": []})) });
    tokio::spawn(async move { axum::serve(tl, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let (s, _fake, ann, bo) = node(dir.path());
    {
        let mut t = s.tidal.write().unwrap();
        t.creds.client_id = "test-cid".into();
        t.api_base = format!("{tidal_base}/v2");
        t.v1_base = format!("{tidal_base}/v1");
    }
    {
        let lib = s.library.lock().unwrap();
        // Owner has official + unofficial TIDAL; Ann has HER own official + unofficial; Bo has NONE
        set_tidal_user(&lib, &Who::Owner, "owner-tok", "111");
        set_tidal_unofficial(&lib, &Who::Owner, "owner-tok", "111");
        set_tidal_user(&lib, &Who::Listener(ANN.into()), "ann-tok", "222");
        set_tidal_unofficial(&lib, &Who::Listener(ANN.into()), "ann-tok", "222");
        lib.set_setting(pm_api::accounts::SOURCE_POLICY_KEY, "own")
            .unwrap();
    }
    let app = router(s.clone());

    // Search, item, and artist use Ann's token; Bo (not signed in) cannot search under SourcePolicy::Own
    let (st, ann_search) = call(&app, &ann, "GET", "/v1/sources/tidal/search?q=test", None).await;
    assert_eq!(st, StatusCode::OK, "ann tidal search: {ann_search}");
    assert_eq!(ann_search["items"][0]["title"], "Ann Search Track");

    let (st, ann_item) = call(&app, &ann, "GET", "/v1/sources/tidal/items/track:1", None).await;
    assert_eq!(st, StatusCode::OK, "ann tidal item: {ann_item}");
    assert_eq!(ann_item["title"], "Ann Item");

    let (st, ann_artist) = call(&app, &ann, "GET", "/v1/sources/tidal/artists/10", None).await;
    assert_eq!(st, StatusCode::OK, "ann artist: {ann_artist}");
    assert_eq!(ann_artist["name"], "Mock Artist");

    let (st, bo_search) = call(&app, &bo, "GET", "/v1/sources/tidal/search?q=test", None).await;
    assert_eq!(
        st,
        StatusCode::PRECONDITION_FAILED,
        "Bo without TIDAL under Own policy must not search via owner: {bo_search}"
    );

    // Even when owner switches to SourcePolicy::Node: Bo still NEVER reads owner's personal library/Discover!
    s.library
        .lock()
        .unwrap()
        .set_setting(pm_api::accounts::SOURCE_POLICY_KEY, "node")
        .unwrap();
    let (st, bo_lib) = call(&app, &bo, "GET", "/v1/sources/tidal/library/tracks", None).await;
    assert_eq!(
        st,
        StatusCode::PRECONDITION_FAILED,
        "Bo has no TIDAL sign-in -> must NEVER read owner's library under SourcePolicy::Node: {bo_lib}"
    );
    let (st, bo_disc) = call(&app, &bo, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(
        st,
        StatusCode::PRECONDITION_FAILED,
        "Bo has no TIDAL sign-in -> must NEVER read owner's Discover: {bo_disc}"
    );

    // Remove official user for Ann so Ann's unofficial library endpoint hits `/v1/users/222/favorites/tracks`
    Who::Listener(ANN.into())
        .put(&s.library.lock().unwrap(), "tidal.user", None)
        .unwrap();
    let (st, ann_lib) = call(&app, &ann, "GET", "/v1/sources/tidal/library/tracks", None).await;
    assert_eq!(st, StatusCode::OK, "ann tidal library: {ann_lib}");
    assert_eq!(ann_lib["items"][0]["title"], "Lib Track for 222");

    // Owner-only sources/servers remain strictly 403 for listeners
    for owner_only in [
        "/v1/sources/plex/search?q=rock",
        "/v1/sources/jellyfin/items/1",
        "/v1/sources/subsonic/artists/1",
        "/v1/sources/podcasts/search?q=news",
        "/v1/sources/radio/search?q=jazz",
        "/v1/sources/youtube/search?q=mv",
        "/v1/sources/deezer/library/tracks",
        "/v1/sources/youtube/discover",
    ] {
        let (st, body) = call(&app, &ann, "GET", owner_only, None).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{owner_only}: {body}");
    }

    let tok_log = seen_tokens.lock().unwrap();
    assert!(
        !tok_log.iter().any(|(_, tok)| tok.contains("owner-tok")),
        "owner token must never be used for listener requests: {tok_log:?}"
    );
}

#[tokio::test]
async fn listener_qobuz_playlist_never_uses_owner_token_under_node_policy() {
    let _api_guard = pm_sources::qobuz::API_TEST_LOCK.lock().await;
    let seen: Arc<Mutex<Vec<(String, String)>>> = Default::default();
    let seen_c = seen.clone();
    let ql = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qobuz_base = format!("http://127.0.0.1:{}", ql.local_addr().unwrap().port());
    let mock = Router::new()
        .route(
            "/playlist/get",
            get({
                let seen = seen_c.clone();
                move |headers: HeaderMap| {
                    let tok = headers
                        .get("x-user-auth-token")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    seen.lock().unwrap().push(("playlist/get".into(), tok.clone()));
                    let (name, desc, track) = if tok == "ann-qobuz-tok" {
                        ("Ann Private Playlist", "Ann notes", "Ann Track")
                    } else {
                        ("Owner Private Qobuz Playlist", "Secret notes", "Secret Track")
                    };
                    async move {
                        Json(serde_json::json!({
                            "id": 123,
                            "name": name,
                            "description": desc,
                            "tracks": {"items": [{
                                "id": 999,
                                "title": track,
                                "duration": 180,
                                "performer": {"name": "Playlist Artist"}
                            }]}
                        }))
                    }
                }
            }),
        )
        .route(
            "/album/get",
            get({
                let seen = seen_c.clone();
                move |headers: HeaderMap| {
                    let tok = headers
                        .get("x-user-auth-token")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    seen.lock().unwrap().push(("album/get".into(), tok));
                    async move {
                        Json(serde_json::json!({
                            "id": "0060253780968",
                            "title": "Public Qobuz Album",
                            "artist": {"name": "Daft Punk"},
                            "tracks": {"items": []}
                        }))
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(ql, mock).await.unwrap() });
    pm_sources::qobuz::set_api_base(&qobuz_base);

    let dir = tempfile::tempdir().unwrap();
    let (s, _fake, ann, bo) = node(dir.path());
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "qobuz.app",
            &serde_json::json!({"id": "100000000", "secret": "s3cret"}).to_string(),
        )
        .unwrap();
        lib.set_setting(pm_api::accounts::SOURCE_POLICY_KEY, "node")
            .unwrap();
        Who::Owner
            .put(
                &lib,
                "qobuz.unofficial",
                Some(
                    &serde_json::json!({
                        "enabled": true,
                        "session": {"token": "owner-qobuz-tok", "user_id": "1", "hires": true}
                    })
                    .to_string(),
                ),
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
    }
    let app = router(s.clone());

    // Bo has no Qobuz sign-in: under SourcePolicy::Node, playlist:123 must NOT use owner's token.
    let (st, bo_pl) = call(&app, &bo, "GET", "/v1/sources/qobuz/items/playlist:123", None).await;
    assert_eq!(
        st,
        StatusCode::PRECONDITION_FAILED,
        "Bo must not read owner's private Qobuz playlist under SourcePolicy::Node: {bo_pl}"
    );
    let bo_str = bo_pl.to_string();
    assert!(!bo_str.contains("Owner Private Qobuz Playlist"));
    assert!(!bo_str.contains("Secret notes"));
    assert!(!bo_str.contains("Secret Track"));

    // Ann has her own Qobuz sign-in: playlist:123 uses Ann's own token, not owner's.
    let (st, ann_pl) = call(&app, &ann, "GET", "/v1/sources/qobuz/items/playlist:123", None).await;
    assert_eq!(st, StatusCode::OK, "Ann playlist: {ann_pl}");
    assert_eq!(ann_pl["title"], "Ann Private Playlist");

    // Equivalent provider lookup through /discover/describe must never leak owner's private playlist.
    let (st, bo_desc) = call(
        &app,
        &bo,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": ["https://open.qobuz.com/playlist/123"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bo describe: {bo_desc}");
    assert!(bo_desc[0]["title"].is_null(), "bo describe leaked: {bo_desc}");
    assert!(!bo_desc.to_string().contains("Owner Private Qobuz Playlist"));

    let calls = seen.lock().unwrap().clone();
    assert!(
        !calls
            .iter()
            .any(|(ep, tok)| ep == "playlist/get" && tok == "owner-qobuz-tok"),
        "owner token must never be sent to playlist/get for listener: {calls:?}"
    );

    // Public album catalogue read under SourcePolicy::Node still works for Bo.
    let (st, bo_alb) = call(
        &app,
        &bo,
        "GET",
        "/v1/sources/qobuz/items/album:0060253780968",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bo public album: {bo_alb}");
    assert_eq!(bo_alb["title"], "Public Qobuz Album");
}
