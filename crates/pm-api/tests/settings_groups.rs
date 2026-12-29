//! Settings in four groups (STEWARD-SETTINGS-GROUPS.md): the person's own preferences
//! (`/v1/me/prefs`, "You"), the node's index of the groups (`/v1/node`), and "This homeserver"
//! answering 404 without a bundled one.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use pm_api::{router, NodeSettings, NodeState};
use pm_audio::PipelineConfig;
use pm_library::Library;
use pm_zones::OutputRegistry;
use serde_json::{json, Value};
use tower::ServiceExt;

const OWNER: &str = "owner-token";
const KEY: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";

async fn call(
    app: &axum::Router,
    token: &str,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(
            body.map(|b| Body::from(b.to_string()))
                .unwrap_or_else(Body::empty),
        )
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

fn node(dir: &std::path::Path) -> std::sync::Arc<NodeState> {
    node_with(dir, Default::default())
}

/// A node whose node.toml sets `tidal` (empty: none).
fn node_with(dir: &std::path::Path, tidal: pm_api::tidal::TidalCredentials) -> std::sync::Arc<NodeState> {
    let db = dir.join("lib.sqlite");
    NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.join("art"),
            mirror_dir: dir.join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: Some(OWNER.into()),
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://127.0.0.1:7788".into(),
            upnp: false,
            cast: false,
            slimproto_port: 0,
            session_secret_path: None,
            tidal,
            spotify: Default::default(),
            acoustid_key: String::new(),
            jamendo: Default::default(),
        },
        Library::open(&db).unwrap(),
        OutputRegistry::new(),
    )
}

#[tokio::test]
async fn preferences_override_the_nodes_defaults_and_say_which_applies() {
    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    let app = router(s.clone());

    // Without a bundled homeserver: "This homeserver" says it isn't configured, and the index leaves it out
    let (st, b) = call(&app, OWNER, "GET", "/v1/homeserver/bundled", None).await;
    assert_eq!(
        (st, b["configured"].as_bool()),
        (StatusCode::OK, Some(false)),
        "{b}"
    );
    let (st, ix) = call(&app, OWNER, "GET", "/v1/node", None).await;
    assert_eq!(st, StatusCode::OK, "{ix}");
    let ids: Vec<&str> = ix["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["you", "device", "node"]);
    // Every route the index names is one the node answers (not 404 for every method)
    for g in ix["groups"].as_array().unwrap() {
        for sec in g["sections"].as_array().unwrap() {
            for r in sec["routes"].as_array().unwrap() {
                let r = r.as_str().unwrap().replace("{id}", "1");
                let mut found = false;
                for m in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
                    // A route nobody serves answers 404 with no body; a handler's 404 (no such
                    // track) carries the node's JSON error
                    let (st, body) = call(&app, OWNER, m, &r, None).await;
                    if (st != StatusCode::NOT_FOUND && st != StatusCode::METHOD_NOT_ALLOWED)
                        || !body.is_null()
                    {
                        found = true;
                        break;
                    }
                }
                assert!(found, "/v1/node lists {r}, which nothing answers");
            }
        }
    }
    // The tunnel answers at its new place as at the old one
    let old = call(&app, OWNER, "GET", "/v1/remote/tunnel", None).await;
    let new = call(&app, OWNER, "GET", "/v1/homeserver/bundled/tunnel", None).await;
    assert_eq!(old, new);

    // Nothing set: the node's defaults apply
    let (st, p) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st, StatusCode::OK, "{p}");
    assert_eq!(p["saved_on"], "node", "not signed in with Pubky");
    assert_eq!(p["home_layout"]["applies"], "node default");
    assert_eq!(p["discover_layout"]["applies"], "node default");
    assert_eq!(
        p["appearance"]["colour_from"],
        json!({"value": "source", "applies": "node default"})
    );
    assert_eq!(p["quality"], json!({}));

    // The node's Home and Discover layouts are everyone's defaults
    call(
        &app,
        OWNER,
        "PUT",
        "/v1/home/layout",
        Some(json!({"order": ["recent"], "hidden": []})),
    )
    .await;
    let (st, dl) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/discover/layout",
        Some(json!({"order": ["svc-new", "tags"], "hidden": ["podcasts"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{dl}");
    let (_, p) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(p["home_layout"]["value"]["order"], json!(["recent"]));
    assert_eq!(p["discover_layout"]["value"]["order"], json!(["svc-new", "tags"]));
    assert_eq!(p["discover_layout"]["value"]["hidden"], json!(["podcasts"]));

    // The owner's own choices win, and say so
    let (st, p) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(
            json!({"home_layout": {"order": ["favourites"], "hidden": ["radio"]},
                    "discover_layout": {"order": ["tags", "svc-new"], "hidden": ["concerts"]},
                    "quality": {"tidal": "max"}, "appearance": {"colour_from": "art"}}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p}");
    assert_eq!(p["home_layout"]["applies"], "yours");
    assert_eq!(p["discover_layout"]["applies"], "yours");
    assert_eq!(p["quality"]["tidal"], json!({"value": "max", "applies": "yours"}));
    assert_eq!(
        p["appearance"]["colour_from"],
        json!({"value": "art", "applies": "yours"})
    );
    // /v1/home/layout and /v1/discover/layout stay the node's; prefs say what applies
    let (_, l) = call(&app, OWNER, "GET", "/v1/home/layout", None).await;
    assert_eq!(l["order"], json!(["recent"]));
    let (_, dl) = call(&app, OWNER, "GET", "/v1/discover/layout", None).await;
    assert_eq!(dl["order"], json!(["svc-new", "tags"]));
    let (_, p2) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(p2["home_layout"]["value"]["order"], json!(["favourites"]));
    assert_eq!(
        p2["discover_layout"]["value"]["order"],
        json!(["tags", "svc-new"])
    );
    // A member left out stays; null drops the override
    let (_, p) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({"home_layout": null, "discover_layout": null, "quality": {"tidal": null}})),
    )
    .await;
    assert_eq!(p["home_layout"]["applies"], "node default");
    assert_eq!(p["discover_layout"]["applies"], "node default");
    assert_eq!(p["discover_layout"]["value"]["hidden"], json!(["podcasts"]));
    assert_eq!(p["quality"], json!({}));
    assert_eq!(p["appearance"]["colour_from"]["value"], "art");
    let (_, l) = call(&app, OWNER, "GET", "/v1/home/layout", None).await;
    assert_eq!(l["order"], json!(["recent"]));

    // Refused: a colour source that doesn't exist, a malformed quality, a bad layout
    for bad in [
        json!({"appearance": {"colour_from": "rainbow"}}),
        json!({"quality": {"tidal": "MAX!"}}),
        json!({"quality": {"Not a source": "max"}}),
        json!({"home_layout": {"order": ["Bad Row"], "hidden": []}}),
        json!({"discover_layout": {"order": ["Bad Row"], "hidden": []}}),
        json!({"apperance": {"colour_from": "art"}}),
    ] {
        let (st, v) = call(&app, OWNER, "PUT", "/v1/me/prefs", Some(bad.clone())).await;
        assert!(
            st == StatusCode::BAD_REQUEST || st == StatusCode::UNPROCESSABLE_ENTITY,
            "{bad} → {st} {v}"
        );
    }

    // A listener cannot change the node's Discover default
    let roster = json!({"people": [{"key": KEY, "access": "music", "music_enabled": true, "added_at": 0}]});
    s.library
        .lock()
        .unwrap()
        .set_setting("people", &roster.to_string())
        .unwrap();
    let listener = pm_api::accounts::mint(&s, KEY).unwrap();
    assert_eq!(
        call(
            &app,
            &listener,
            "PUT",
            "/v1/discover/layout",
            Some(json!({"order": ["tags"], "hidden": []})),
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (st, p) = call(
        &app,
        &listener,
        "PUT",
        "/v1/me/prefs",
        Some(json!({"appearance": {"colour_from": "source"}})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p}");
    assert_eq!(p["saved_on"], "node");
    assert_eq!(
        p["appearance"]["colour_from"],
        json!({"value": "source", "applies": "yours"})
    );
    let (_, p) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(p["appearance"]["colour_from"]["value"], "art");
    // The index of the node's settings is the owner's
    assert_eq!(
        call(&app, &listener, "GET", "/v1/node", None).await.0,
        StatusCode::FORBIDDEN
    );

    // Service apps: one list, never a secret
    let (st, apps) = call(&app, OWNER, "GET", "/v1/node/apps", None).await;
    assert_eq!(st, StatusCode::OK, "{apps}");
    let ids: Vec<&str> = apps
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["id"].as_str().unwrap())
        .collect();
    for want in [
        "spotify",
        "tidal",
        "tidal-full",
        "soundcloud",
        "youtube",
        "lastfm",
        "jamendo",
        "acoustid",
        "google-drive",
        "onedrive",
    ] {
        assert!(ids.contains(&want), "{want} missing from {ids:?}");
    }
    assert!(!ids.contains(&"qobuz"), "Qobuz setup is automatic");
    let find = |a: &Value, id: &str| {
        a.as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(find(&apps, "spotify")["configured"], false);
    assert!(find(&apps, "spotify")["get_one"]
        .as_str()
        .unwrap()
        .starts_with("https://"));
    let secret = "0123456789abcdef0123456789abcdef";
    let (st, v) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/sources/spotify/app",
        Some(json!({"client_id": "fedcba9876543210fedcba9876543210"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (st, v) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/lastfm",
        Some(json!({"api_key": "aaaabbbbccccddddaaaabbbbccccdddd", "api_secret": secret})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (_, apps) = call(&app, OWNER, "GET", "/v1/node/apps", None).await;
    assert_eq!(find(&apps, "spotify")["configured"], true);
    assert_eq!(find(&apps, "spotify")["from"], "settings");
    assert_eq!(find(&apps, "lastfm")["configured"], true);
    assert_eq!(find(&apps, "lastfm")["from"], "settings");
    assert!(!apps.to_string().contains(secret), "a secret in {apps}");
    assert_eq!(
        call(&app, &listener, "GET", "/v1/node/apps", None).await.0,
        StatusCode::FORBIDDEN
    );
}

/// Settings › Service apps (TASK-service-apps-builtin.md): the admin's own TIDAL, Jamendo and
/// drive apps are set here and win over the build's own; node.toml wins over them; a secret is
/// never answered; a change of app signs out what the old app signed in; a restart keeps them.
#[tokio::test]
async fn own_apps_are_set_in_service_apps_and_node_toml_wins() {
    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    let app = router(s.clone());
    let find = |a: &Value, id: &str| {
        a.as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == id)
            .cloned()
            .unwrap()
    };
    let (_, apps) = call(&app, OWNER, "GET", "/v1/node/apps", None).await;
    let tidal = find(&apps, "tidal");
    let built = pm_api::project_apps::tidal_client_id();
    assert_eq!(tidal["builtin"], built.is_some());
    assert_eq!(tidal["set"], "PUT /v1/node/apps/tidal");
    assert_eq!(tidal["fields"][0]["name"], "client_id");
    assert_eq!(tidal["fields"][1]["secret"], true);
    assert!(tidal["limits"].as_str().unwrap().contains("30-second previews"));
    assert_eq!(
        tidal["redirects"][1], "http://127.0.0.1:7788/tidal/callback",
        "{tidal}"
    );
    // A row that can be set says what it takes
    for a in apps.as_array().unwrap() {
        assert!(
            a["set"].is_null() || !a["fields"].as_array().unwrap().is_empty(),
            "{a}"
        );
    }

    // A TIDAL sign-in made with the build's app goes when the app changes
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "tidal.user",
            r#"{"access_token":"a","refresh_token":"r","expires_at":0}"#,
        )
        .unwrap();
    let (st, row) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/tidal",
        Some(json!({"client_id": "my-own-tidal-id", "client_secret": "my-own-tidal-secret"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{row}");
    assert_eq!(
        (row["configured"].as_bool(), row["from"].as_str()),
        (Some(true), Some("settings"))
    );
    assert_eq!(s.tidal.read().unwrap().creds.client_id, "my-own-tidal-id");
    assert!(s
        .library
        .lock()
        .unwrap()
        .get_setting("tidal.user")
        .unwrap()
        .is_none());
    let (_, apps) = call(&app, OWNER, "GET", "/v1/node/apps", None).await;
    let text = apps.to_string();
    assert!(
        !text.contains("my-own-tidal-secret") && !text.contains("my-own-tidal-id"),
        "{text}"
    );

    // The drives and Jamendo, the same way; OneDrive is a public client. A drive signed in with
    // the old app is signed out (its refresh token can't work with the new app)
    s.drives.write().unwrap().accounts.insert(
        pm_api::drives::Provider::Google,
        pm_api::drives::Account {
            refresh_token: "from-the-old-app".into(),
            access_token: String::new(),
            expires_at: 0,
            user: Some("me@example.org".into()),
        },
    );
    for (id, body) in [
        (
            "google-drive",
            json!({"client_id": "g.apps.example", "client_secret": "g-secret"}),
        ),
        ("jamendo", json!({"client_id": "jam-id"})),
        (
            "onedrive",
            json!({"client_id": "00000000-0000-0000-0000-000000000001"}),
        ),
    ] {
        let (st, row) = call(&app, OWNER, "PUT", &format!("/v1/node/apps/{id}"), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{id}: {row}");
        assert_eq!(row["from"], "settings", "{id}");
    }
    assert_eq!(
        s.drives.read().unwrap().apps[&pm_api::drives::Provider::Google].client_secret,
        "g-secret"
    );
    assert!(
        !s.drives
            .read()
            .unwrap()
            .accounts
            .contains_key(&pm_api::drives::Provider::Google),
        "the old app's sign-in goes"
    );
    assert_eq!(s.jamendo.read().unwrap().creds.client_id, "jam-id");
    let (st, r) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/onedrive",
        Some(json!({"client_id": "x", "client_secret": "y"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{r}");
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/spotify",
        Some(json!({"client_id": "x"})),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/tidal",
        Some(json!({"client_id": "two words"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // A restart keeps them
    drop(app);
    let again = node(dir.path());
    pm_api::apps::apply_own(&again);
    assert_eq!(
        again.tidal.read().unwrap().creds.client_secret,
        "my-own-tidal-secret"
    );
    assert_eq!(
        again.drives.read().unwrap().apps[&pm_api::drives::Provider::Onedrive].client_id,
        "00000000-0000-0000-0000-000000000001"
    );
    let app = router(again.clone());

    // Back to the build's own app (or none in a build without one)
    let (st, row) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/tidal",
        Some(json!({"client_id": ""})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{row}");
    assert_eq!(row["from"].as_str(), built.map(|_| "builtin"));
    assert_eq!(
        again.tidal.read().unwrap().creds.client_id,
        built.unwrap_or_default()
    );
    assert_eq!(again.tidal.read().unwrap().creds.client_secret, "");

    // node.toml wins: the admin's own app is kept but not used, and can't be set here
    call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/tidal",
        Some(json!({"client_id": "my-own-tidal-id"})),
    )
    .await;
    drop(app);
    let toml = node_with(
        dir.path(),
        pm_api::tidal::TidalCredentials {
            client_id: "from-node-toml".into(),
            ..Default::default()
        },
    );
    pm_api::apps::apply_own(&toml);
    assert_eq!(toml.tidal.read().unwrap().creds.client_id, "from-node-toml");
    let app = router(toml.clone());
    let (_, apps) = call(&app, OWNER, "GET", "/v1/node/apps", None).await;
    let tidal = find(&apps, "tidal");
    assert_eq!(tidal["from"], "config");
    assert!(tidal["set"].is_null(), "{tidal}");
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/tidal",
        Some(json!({"client_id": "x"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
}

/// Review of #149 (apps.rs:190): where an app comes from is recorded, not guessed from client ids.
/// A restored backup brings the settings' own app with another id than the one in use; that one
/// is still the admin's (not node.toml's), so it can be changed (no 409), and says so.
#[tokio::test]
async fn an_own_app_replaced_by_a_restore_is_still_the_admins() {
    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    pm_api::apps::apply_own(&s);
    let app = router(s.clone());
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/tidal",
        Some(json!({"client_id": "in-use-id", "client_secret": "in-use-secret"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // A restore writes the backup's own apps into the settings
    s.library
        .lock()
        .unwrap()
        .set_setting(
            pm_api::apps::OWN_KEY,
            r#"{"tidal":{"client_id":"restored-id","client_secret":"restored-secret"}}"#,
        )
        .unwrap();
    let (_, apps) = call(&app, OWNER, "GET", "/v1/node/apps", None).await;
    let tidal = apps
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "tidal")
        .cloned()
        .unwrap();
    assert_eq!(tidal["from"], "settings", "{tidal}");
    assert_eq!(tidal["set"], "PUT /v1/node/apps/tidal");
    let (st, row) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/node/apps/tidal",
        Some(json!({"client_id": "next-id"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{row}");
    assert_eq!(s.tidal.read().unwrap().creds.client_id, "next-id");
}

#[tokio::test]
#[allow(deprecated)]
async fn prefs_rewrite_keeps_smart_collections_when_remote_is_newer_and_exposes_overwrite_when_local_is_newer(
) {
    use axum::extract::{Request, State};
    use axum::http::Method;
    use axum::response::{IntoResponse, Response};
    use pm_api::sync::PubkySync;
    use pm_pubky::homeserver::{NodeHomeserver, LOGIN_CAPABILITIES, PREFS_PATH};
    use pubky::pkarr::dns::rdata::SVCB;
    use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
    use pubky::{Keypair, Pubky, PubkyHttpClient};
    use std::collections::HashMap;
    use std::num::NonZeroUsize;
    use std::sync::{Arc, Mutex};

    struct MemHs {
        owner: String,
        session: Vec<u8>,
        files: Mutex<HashMap<String, Vec<u8>>>,
    }

    async fn hs_handler(State(hs): State<Arc<MemHs>>, req: Request) -> Response {
        let path = req.uri().path().to_string();
        if path == "/info" {
            return axum::Json(json!({"features": []})).into_response();
        }
        let expected = format!("{}=prefs-test-cookie", hs.owner);
        if req.headers().get("cookie").and_then(|v| v.to_str().ok()) != Some(&expected) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        if path == "/session" {
            return hs.session.clone().into_response();
        }
        match *req.method() {
            Method::GET => hs
                .files
                .lock()
                .unwrap()
                .get(&path)
                .cloned()
                .map(|b| b.into_response())
                .unwrap_or_else(|| StatusCode::NOT_FOUND.into_response()),
            Method::PUT | Method::POST => {
                let bytes = axum::body::to_bytes(req.into_body(), usize::MAX)
                    .await
                    .unwrap_or_default()
                    .to_vec();
                hs.files.lock().unwrap().insert(path, bytes);
                StatusCode::CREATED.into_response()
            }
            Method::DELETE => {
                hs.files.lock().unwrap().remove(&path);
                StatusCode::NO_CONTENT.into_response()
            }
            _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
        }
    }

    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let owner = Keypair::random();
    let hs_key = Keypair::random();
    let hs = Arc::new(MemHs {
        owner: owner.public_key().z32(),
        session: pubky::CookieSessionRecord::new(
            &owner.public_key(),
            LOGIN_CAPABILITIES.parse().unwrap(),
            None,
        )
        .serialize(),
        files: Default::default(),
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
    let app_hs = axum::Router::new().fallback(hs_handler).with_state(hs.clone());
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
        .restore_session(&format!("{}:prefs-test-cookie", hs.owner))
        .await
        .unwrap();
    let sync = Arc::new(PubkySync::from_session(
        NodeHomeserver::from_pubky(pubky),
        session,
    ));

    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    s.set_sync(Some(sync));
    let app = router(s.clone());

    // 1. Homeserver prefs.json written by phone mode (has smart_collections, newer than node's local default).
    let remote_smart = json!({
        "0035WKVKQDHSM": {
            "id": "0035WKVKQDHSM",
            "name": "Phone Dub",
            "reach": "me",
            "tags": ["dub"],
            "match": "any",
            "updated_at": 4_000_000
        }
    });
    hs.files.lock().unwrap().insert(
        PREFS_PATH.to_string(),
        serde_json::to_vec(&json!({
            "version": 1,
            "updated_at": 5_000,
            "quality": { "tidal": "high" },
            "smart_collections": remote_smart
        }))
        .unwrap(),
    );

    // Node rewrites prefs.json via PUT /v1/me/prefs: settles onto remote first, preserving smart_collections.
    let (st, p) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({"quality": {"tidal": "max"}})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p}");
    assert_eq!(p["saved_on"], "homeserver", "{p}");
    let after1: Value = serde_json::from_slice(hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert_eq!(after1["quality"]["tidal"], "max");
    assert_eq!(
        after1["smart_collections"], remote_smart,
        "remote-newer rewrite keeps smart_collections via Prefs::extra: {after1}"
    );

    // 2. When the node's local prefs has a newer updated_at (e.g. offline edit or ahead clock) and
    //    the phone later adds another smart_collection with an older top-level updated_at, the node's
    //    current settle_owner overwrites prefs.json whole and wipes smart_collections unless merged.
    let local_ahead_at = after1["updated_at"].as_u64().unwrap() + 100_000;
    {
        let lib = s.library.lock().unwrap();
        let mut cur: Value = serde_json::from_str(&lib.get_setting("me.prefs").unwrap().unwrap()).unwrap();
        cur["updated_at"] = json!(local_ahead_at);
        cur.as_object_mut().unwrap().remove("smart_collections");
        lib.set_setting("me.prefs", &cur.to_string()).unwrap();
    }
    let phone_wrote_at = local_ahead_at - 50_000;
    hs.files.lock().unwrap().insert(
        PREFS_PATH.to_string(),
        serde_json::to_vec(&json!({
            "version": 1,
            "updated_at": phone_wrote_at,
            "quality": { "tidal": "high" },
            "smart_collections": remote_smart
        }))
        .unwrap(),
    );
    let (st, _) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st, StatusCode::OK);
    let after2: Value = serde_json::from_slice(hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert!(
        after2.get("smart_collections").is_none(),
        "before shared merge, local-newer prefs overwrites remote smart_collections: {after2}"
    );

    server.shutdown();
}
