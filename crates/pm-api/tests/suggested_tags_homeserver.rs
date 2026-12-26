//! Proof through a real recording TLS stand-in homeserver (like `health_homeserver.rs`) that
//! Pinakes suggested tags and `"suggested"` smart collections NEVER leak into the owner's
//! homeserver `/pub/social/v1/tags/`, `/priv/music/v1/feeds/`, or `settings.json`.

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Json;
use http_body_util::BodyExt;
use pm_api::sync::PubkySync;
use pm_api::{router, NodeSettings, NodeState};
use pm_library::Library;
use pm_model::{Album, Artist, AudioFile, AudioFormat, Mbid, Track};
use pm_pubky::homeserver::{NodeHomeserver, LOGIN_CAPABILITIES, NODE_SETTINGS_PATH};
use pubky::pkarr::dns::rdata::SVCB;
use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
use pubky::{Keypair, Pubky, PubkyHttpClient};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

#[derive(Clone, Debug)]
struct RecordedWrite {
    method: Method,
    path: String,
    body: Vec<u8>,
}

struct RecordingHomeserver {
    owner: String,
    session: Vec<u8>,
    files: Mutex<HashMap<String, Vec<u8>>>,
    writes: Mutex<Vec<RecordedWrite>>,
}

async fn handle_hs(State(hs): State<Arc<RecordingHomeserver>>, request: Request) -> Response {
    let path = request.uri().path().to_string();
    let query = request.uri().query().unwrap_or("").to_string();
    let method = request.method().clone();
    if path == "/info" {
        return Json(json!({"features": []})).into_response();
    }
    // Public `/pub/` reads need no session cookie on a real homeserver.
    let public_read = path.starts_with("/pub/") && matches!(method, Method::GET | Method::HEAD);
    let expected = format!("{}=suggested-hs-cookie", hs.owner);
    let authed = request.headers().get("cookie").and_then(|h| h.to_str().ok()) == Some(&expected);
    if !public_read && !authed {
        eprintln!(
            "handle_hs 401 on {} {} (cookie={:?})",
            method,
            path,
            request.headers().get("cookie").and_then(|v| v.to_str().ok())
        );
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if path == "/session" {
        return hs.session.clone().into_response();
    }

    match method {
        Method::HEAD => {
            if hs.files.lock().unwrap().contains_key(&path) {
                StatusCode::OK.into_response()
            } else {
                StatusCode::NOT_FOUND.into_response()
            }
        }
        Method::GET => {
            if query.contains("limit=") || path.ends_with('/') {
                let files = hs.files.lock().unwrap();
                let mut keys: Vec<String> = files
                    .keys()
                    .filter(|k| k.starts_with(&path))
                    .map(|k| format!("pubky://{}{k}", hs.owner))
                    .collect();
                keys.sort();
                return keys.join("\n").into_response();
            }
            if let Some(bytes) = hs.files.lock().unwrap().get(&path).cloned() {
                return bytes.into_response();
            }
            StatusCode::NOT_FOUND.into_response()
        }
        Method::PUT | Method::POST => {
            let body = axum::body::to_bytes(request.into_body(), usize::MAX)
                .await
                .unwrap_or_default()
                .to_vec();
            hs.files.lock().unwrap().insert(path.clone(), body.clone());
            hs.writes
                .lock()
                .unwrap()
                .push(RecordedWrite { method, path, body });
            StatusCode::CREATED.into_response()
        }
        Method::DELETE => {
            hs.files.lock().unwrap().remove(&path);
            hs.writes.lock().unwrap().push(RecordedWrite {
                method,
                path,
                body: Vec::new(),
            });
            StatusCode::NO_CONTENT.into_response()
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

struct SignedInFixture {
    hs: Arc<RecordingHomeserver>,
    node: Arc<NodeState>,
    app: axum::Router,
    sync: Arc<PubkySync>,
    server: axum_server::Handle<std::net::SocketAddr>,
    _dir: tempfile::TempDir,
}

impl Drop for SignedInFixture {
    fn drop(&mut self) {
        self.server.shutdown();
    }
}

impl SignedInFixture {
    #[allow(deprecated)]
    async fn start(pinakes_base: String) -> Self {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let owner = Keypair::random();
        let hs_key = Keypair::random();
        let hs = Arc::new(RecordingHomeserver {
            owner: owner.public_key().z32(),
            session: pubky::CookieSessionRecord::new(
                &owner.public_key(),
                LOGIN_CAPABILITIES.parse().unwrap(),
                None,
            )
            .serialize(),
            files: Default::default(),
            writes: Default::default(),
        });
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem(
            cert.cert.pem().into_bytes(),
            cert.signing_key.serialize_pem().into_bytes(),
        )
        .await
        .unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = axum_server::Handle::new();
        let handle = server.clone();
        let app_hs = axum::Router::new().fallback(handle_hs).with_state(hs.clone());
        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .handle(handle)
                .serve(app_hs.into_make_service())
                .await
                .unwrap();
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), server.listening())
            .await
            .unwrap()
            .unwrap();

        let cache = Arc::new(InMemoryCache::new(NonZeroUsize::new(2).unwrap()));
        let mut target = SVCB::new(1, "localhost".try_into().unwrap());
        target.set_port(port);
        let hs_packet = SignedPacket::builder()
            .https(".".try_into().unwrap(), target, 3600)
            .sign(&hs_key)
            .unwrap();
        let user_packet = SignedPacket::builder()
            .https(
                "_pubky".try_into().unwrap(),
                SVCB::new(0, hs_key.public_key().z32().as_str().try_into().unwrap()),
                3600,
            )
            .sign(&owner)
            .unwrap();
        cache.put(&hs_packet.public_key().into(), &hs_packet);
        cache.put(&user_packet.public_key().into(), &user_packet);
        let mut builder = PubkyHttpClient::builder();
        builder.pkarr(|b| b.no_default_network().bootstrap(&["127.0.0.1:1"]).cache(cache));
        builder
            .add_root_certificates_pem(cert.cert.pem().as_bytes())
            .unwrap();
        let pubky = Pubky::with_client(builder.build().unwrap());
        let session = pubky
            .restore_session(&format!("{}:suggested-hs-cookie", hs.owner))
            .await
            .unwrap();
        let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
        let sync = Arc::new(PubkySync::from_session(
            NodeHomeserver::from_pubky(pubky),
            session,
        ));
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        let node = NodeState::new(
            NodeSettings {
                name: "suggested-hs-test".into(),
                version: "0".into(),
                db_path: db.clone(),
                scan_folders: vec![],
                art_dir: dir.path().join("art"),
                mirror_dir: dir.path().join("mirror"),
                pipeline: Default::default(),
                token: Some("hs-test-secret".into()),
                subsonic_user: "pubky".into(),
                pubky: pm_pubky::PmPubkyConfig {
                    network: pm_pubky::Network::Testnet,
                    pinakes_base,
                    user_agent_contact: "test@example.org".into(),
                    ..Default::default()
                },
                public_url: "http://127.0.0.1:1".into(),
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
            pm_zones::OutputRegistry::new(),
        );
        node.set_homeserver(homeserver);
        node.set_sync(Some(sync.clone()));
        Self {
            hs,
            app: router(node.clone()),
            node,
            sync,
            server,
            _dir: dir,
        }
    }
}

async fn api_json(app: &axum::Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let b = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", "Bearer hs-test-secret");
    let req = match body {
        Some(v) => b
            .header("content-type", "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let st = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let val = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (st, val)
}

#[tokio::test]
async fn signed_in_node_never_writes_suggested_tags_or_suggested_smart_to_homeserver() {
    let pk_mock = axum::Router::new()
        .route(
            "/v1/info",
            get(|| async { Json(json!({ "catalogues": [{ "name": "musicbrainz", "enabled": true }] })) }),
        )
        .route("/v1/resources/by-uri", get(|| async { StatusCode::NOT_FOUND }))
        .route(
            "/v1/resources/lookup",
            post(|Json(body): Json<Value>| async move {
                let uris = body["uris"].as_array().cloned().unwrap_or_default();
                let cards: Vec<_> = uris
                    .into_iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .map(|u| {
                        json!({
                            "id": "pk-1",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["dub"]
                        })
                    })
                    .collect();
                Json(Value::Array(cards))
            }),
        )
        .route(
            "/v1/resolve",
            post(|Json(body): Json<Value>| async move {
                let uri = body["uri"].as_str().unwrap_or("");
                Json(json!({
                    "id": "pk-res",
                    "uri": uri,
                    "status": "ok",
                    "type": "MusicRecording",
                    "labels": ["dub", "techno"],
                    "credits": [{
                        "field": "labels",
                        "provider": "musicbrainz"
                    }]
                }))
            }),
        );
    let pk_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pk_port = pk_listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(pk_listener, pk_mock).await.unwrap() });

    let fix = SignedInFixture::start(format!("http://127.0.0.1:{pk_port}")).await;
    let rec = "55551111-1111-4111-8111-111111111111";
    let ar = "66661111-1111-4111-8111-111111111111";
    let rg = "77771111-1111-4111-8111-111111111111";

    let tid = {
        let lib = fix.node.library.lock().expect("library");
        lib.upsert_track(&Track {
            id: None,
            title: "Iso Song".into(),
            artists: vec![Artist {
                id: None,
                name: "Iso Act".into(),
                mbid: Some(Mbid::parse(ar).unwrap()),
            }],
            album: Some(Album {
                id: None,
                title: "Iso LP".into(),
                album_artist: Some("Iso Act".into()),
                release_mbid: None,
                release_group_mbid: Some(Mbid::parse(rg).unwrap()),
                year: Some(2023),
                upc: None,
                total_discs: None,
            }),
            track_no: Some(1),
            disc_no: Some(1),
            duration_ms: Some(180_000),
            file: AudioFile {
                path: "/music/iso.flac".into(),
                size_bytes: 1000,
                mtime_unix: 10,
                container: "flac".into(),
                format: AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(180_000),
            },
            recording_mbid: Some(Mbid::parse(rec).unwrap()),
            isrc: None,
            acoustid: None,
            canonical: Some((
                pm_model::MusicUri::Recording {
                    mbid: Mbid::parse(rec).unwrap(),
                },
                pm_model::Confidence::TaggedMbid,
            )),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        })
        .unwrap()
        .0
    };

    // Bookmark & tag a service song, fetch Pinakes card into node suggested-tags store,
    // and open the owner's tag list & suggestions picker.
    let svc_uri = "https://tidal.com/track/707";
    let (st, _) = api_json(&fix.app, "PUT", "/v1/bookmarks", Some(json!({ "uri": svc_uri }))).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = api_json(
        &fix.app,
        "PUT",
        "/v1/tags",
        Some(json!({ "uri": svc_uri, "label": "human-note" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let card =
        pm_api::pinakes_reader::card(&fix.node, &format!("https://musicbrainz.org/recording/{rec}")).await;
    assert!(matches!(card, pm_api::pinakes_reader::Card::Found(_)));

    // Verify suggested tags endpoint sees `"dub"` and `"techno"`, and tagger/tag list stays clean
    let (st, s_res) = api_json(
        &fix.app,
        "GET",
        &format!("/v1/tags/suggested?track_id={tid}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{s_res}");
    assert_eq!(s_res["tags"].as_array().unwrap().len(), 2, "{s_res}");
    let (st, _all_tags) = api_json(&fix.app, "GET", "/v1/tags", None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, picker) = api_json(
        &fix.app,
        "GET",
        &format!("/v1/tags/suggestions?track_id={tid}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{picker}");
    assert_eq!(picker["suggested"].as_array().unwrap().len(), 2);

    // Create `"suggested"` collection, create `"all"` collection then edit to `"suggested"`,
    // plus create & delete a `"suggested"` collection.
    let (st, sc_sug) = api_json(
        &fix.app,
        "POST",
        "/v1/smart",
        Some(json!({
            "name": "Local Suggested Dub",
            "reach": "suggested",
            "tags": ["dub"],
            "matches": "all",
            "sort": "title",
            "limit": 10
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sc_sug}");
    let sc_sug_id = sc_sug["id"].as_str().unwrap().to_string();

    let (st, sc_del) = api_json(
        &fix.app,
        "POST",
        "/v1/smart",
        Some(json!({
            "name": "Deleted Suggested",
            "reach": "suggested",
            "tags": ["dub"],
            "matches": "all",
            "sort": "title",
            "limit": 10
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let sc_del_id = sc_del["id"].as_str().unwrap().to_string();
    let (st, _) = api_json(&fix.app, "DELETE", &format!("/v1/smart/{sc_del_id}"), None).await;
    assert_eq!(st, StatusCode::OK);

    let (st, sc_edit) = api_json(
        &fix.app,
        "POST",
        "/v1/smart",
        Some(json!({
            "name": "Switched To Suggested",
            "reach": "all",
            "tags": ["dub"],
            "matches": "all",
            "sort": "title",
            "limit": 10
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sc_edit}");
    let sc_edit_id = sc_edit["id"].as_str().unwrap().to_string();
    // Wait briefly for the initial `"all"` feed write before switching to `"suggested"`.
    for _ in 0..40 {
        let has_feed = fix
            .hs
            .files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with("/priv/music/v1/feeds/"));
        if has_feed {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let (st, _) = api_json(
        &fix.app,
        "PUT",
        &format!("/v1/smart/{sc_edit_id}"),
        Some(json!({
            "name": "Switched To Suggested",
            "reach": "suggested",
            "tags": ["dub"],
            "matches": "all",
            "sort": "title",
            "limit": 10
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Wait briefly for background `forget_feed` (`DELETE /priv/music/v1/feeds/...`) to complete.
    for _ in 0..40 {
        let still_has = fix
            .hs
            .files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with("/priv/music/v1/feeds/") || k.starts_with("/pub/music/v1/feeds/"));
        if !still_has {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    // Run real PubkySync + settings backup while signed in to the stand-in homeserver
    let _ = fix.sync.sync(&fix.node.library).await.unwrap();
    fix.sync.backup_settings(&fix.node).await.unwrap();

    // Assert ZERO suggested tag writes (`dub`/`techno`) hit HS (only the explicit `"human-note"`
    // tag synced), ZERO feeds remain on HS after editing `"all"` -> `"suggested"`, and at most
    // the 1 initial `"all"` feed was ever PUT (never `sc_sug` or `sc_del`).
    let writes = fix.hs.writes.lock().unwrap().clone();
    let tag_writes: Vec<String> = writes
        .iter()
        .filter(|w| w.path.starts_with("/pub/social/v1/tags/") || w.path.starts_with("/pub/pubky.app/tags/"))
        .map(|w| format!("{} {} ({})", w.method, w.path, String::from_utf8_lossy(&w.body)))
        .collect();
    assert_eq!(
        tag_writes.len(),
        1,
        "only explicit human tag must sync before tapping a suggestion: {tag_writes:?}"
    );
    assert!(
        tag_writes[0].contains("\"label\":\"human-note\""),
        "{tag_writes:?}"
    );
    let remaining_feeds: Vec<String> = fix
        .hs
        .files
        .lock()
        .unwrap()
        .keys()
        .filter(|k| k.starts_with("/priv/music/v1/feeds/") || k.starts_with("/pub/music/v1/feeds/"))
        .cloned()
        .collect();
    assert!(
        remaining_feeds.is_empty(),
        "suggested smart collection left feeds on homeserver: {remaining_feeds:?}"
    );
    let put_feeds: Vec<String> = writes
        .iter()
        .filter(|w| w.path.starts_with("/priv/music/v1/feeds/") || w.path.starts_with("/pub/music/v1/feeds/"))
        .filter(|w| w.method != Method::DELETE)
        .map(|w| format!("{} {}", w.method, w.path))
        .collect();
    assert!(
        put_feeds.len() <= 1,
        "suggested smart collections wrote unexpected feeds: {put_feeds:?}"
    );

    let settings_bytes = fix
        .hs
        .files
        .lock()
        .unwrap()
        .get(NODE_SETTINGS_PATH)
        .cloned()
        .expect("settings.json should be uploaded");
    let settings_json: Value = serde_json::from_slice(&settings_bytes).unwrap();
    let map = settings_json["settings"].as_object().unwrap();
    assert!(
        !map.contains_key(&format!("smart.{sc_sug_id}"))
            && !map.contains_key(&format!("smart.{sc_del_id}"))
            && !map.contains_key(&format!("smart.{sc_edit_id}")),
        "suggested smart collection leaked into settings.json: {settings_json}"
    );

    // Tap ONE suggestion (`"dub"`) -> PUT /v1/tags -> sync -> EXACTLY that one suggestion writes
    // to `/pub/social/v1/tags/` (`"techno"` stays off the homeserver!).
    let (st, tag_resp) = api_json(
        &fix.app,
        "PUT",
        "/v1/tags",
        Some(json!({ "track_id": tid, "label": "dub" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{tag_resp}");
    assert_ne!(
        tag_resp["uri"].as_str(),
        Some(format!("track:{tid}").as_str()),
        "track should have publishable MBID canonical URI: {tag_resp}"
    );
    let r2 = fix.sync.sync(&fix.node.library).await.unwrap();
    assert!(r2.errors.is_empty(), "{r2:?}");
    let writes2 = fix.hs.writes.lock().unwrap().clone();
    let tag_writes2: Vec<String> = writes2
        .iter()
        .filter(|w| w.path.starts_with("/pub/social/v1/tags/"))
        .map(|w| String::from_utf8_lossy(&w.body).into_owned())
        .collect();
    assert_eq!(tag_writes2.len(), 2, "{tag_writes2:?}");
    assert!(tag_writes2.iter().any(|b| b.contains("\"label\":\"dub\"")));
    assert!(!tag_writes2.iter().any(|b| b.contains("\"label\":\"techno\"")));
}
