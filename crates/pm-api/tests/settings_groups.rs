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

#[allow(deprecated)]
mod mem_hs_support {
    use axum::extract::{Request, State};
    use axum::http::{Method, StatusCode};
    use axum::response::{IntoResponse, Response};
    use pm_api::sync::PubkySync;
    use pm_api::NodeState;
    use pm_pubky::homeserver::{NodeHomeserver, LOGIN_CAPABILITIES};
    use pubky::pkarr::dns::rdata::SVCB;
    use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
    use pubky::{Keypair, Pubky, PubkyHttpClient};
    use serde_json::json;
    use std::collections::HashMap;
    use std::num::NonZeroUsize;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    pub struct MemHs {
        pub owner: String,
        pub session: Vec<u8>,
        pub files: Mutex<HashMap<String, Vec<u8>>>,
        pub down: AtomicBool,
    }

    async fn hs_handler(State(hs): State<Arc<MemHs>>, req: Request) -> Response {
        let path = req.uri().path().to_string();
        if path == "/info" {
            return axum::Json(json!({"features": []})).into_response();
        }
        let is_public_read = path.starts_with("/pub/") && matches!(*req.method(), Method::GET | Method::HEAD);
        if !is_public_read {
            let expected = format!("{}=prefs-test-cookie", hs.owner);
            if req.headers().get("cookie").and_then(|v| v.to_str().ok()) != Some(&expected) {
                return StatusCode::UNAUTHORIZED.into_response();
            }
        }
        if path == "/session" {
            return hs.session.clone().into_response();
        }
        if hs.down.load(Ordering::SeqCst) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        match *req.method() {
            Method::HEAD => {
                if hs.files.lock().unwrap().contains_key(&path) {
                    StatusCode::OK.into_response()
                } else {
                    StatusCode::NOT_FOUND.into_response()
                }
            }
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

    pub struct MemHsHarness {
        pub hs: Arc<MemHs>,
        pub server: axum_server::Handle<std::net::SocketAddr>,
        pub port: u16,
        pub owner_keypair: Keypair,
        pub hs_key: Keypair,
        pub ca_pem: String,
    }

    pub async fn start_mem_hs() -> MemHsHarness {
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
            down: AtomicBool::new(false),
        });
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let ca_pem = cert.cert.pem();
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem(
            ca_pem.as_bytes().to_vec(),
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
        MemHsHarness {
            hs,
            server,
            port,
            owner_keypair: owner,
            hs_key,
            ca_pem,
        }
    }

    pub async fn make_sync(h: &MemHsHarness) -> Arc<PubkySync> {
        let cache = Arc::new(InMemoryCache::new(NonZeroUsize::new(2).unwrap()));
        let mut target = SVCB::new(1, "localhost".try_into().unwrap());
        target.set_port(h.port);
        let hs_packet = SignedPacket::builder()
            .https(".".try_into().unwrap(), target, 3600)
            .sign(&h.hs_key)
            .unwrap();
        let user_packet = SignedPacket::builder()
            .https(
                "_pubky".try_into().unwrap(),
                SVCB::new(0, h.hs_key.public_key().z32().as_str().try_into().unwrap()),
                3600,
            )
            .sign(&h.owner_keypair)
            .unwrap();
        cache.put(&hs_packet.public_key().into(), &hs_packet);
        cache.put(&user_packet.public_key().into(), &user_packet);
        let mut builder = PubkyHttpClient::builder();
        builder.pkarr(|b| b.no_default_network().bootstrap(&["127.0.0.1:1"]).cache(cache));
        builder.add_root_certificates_pem(h.ca_pem.as_bytes()).unwrap();
        let pubky = Pubky::with_client(builder.build().unwrap());
        let session = pubky
            .restore_session(&format!("{}:prefs-test-cookie", h.hs.owner))
            .await
            .unwrap();
        Arc::new(PubkySync::from_session(
            NodeHomeserver::from_pubky(pubky),
            session,
        ))
    }

    pub async fn attach(h: &MemHsHarness, s: &Arc<NodeState>) -> Arc<PubkySync> {
        let sync = make_sync(h).await;
        s.set_sync(Some(sync.clone()));
        sync
    }
}

#[tokio::test]
async fn prefs_rewrite_keeps_smart_collections_regardless_of_updated_at_order() {
    use pm_pubky::homeserver::PREFS_PATH;

    let h = mem_hs_support::start_mem_hs().await;
    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    mem_hs_support::attach(&h, &s).await;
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
    h.hs.files.lock().unwrap().insert(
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
    let after1: Value = serde_json::from_slice(h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert_eq!(after1["quality"]["tidal"], "max");
    assert_eq!(
        after1["smart_collections"], remote_smart,
        "remote-newer rewrite keeps smart_collections via Prefs::extra: {after1}"
    );

    // 2. When the node's local prefs has a newer updated_at (e.g. offline edit or ahead clock) and
    //    the phone later adds another smart_collection with an older top-level updated_at, the node
    //    merges smart_collections via pm_pubky::smart_prefs rather than wiping them.
    let local_ahead_at = after1["updated_at"].as_u64().unwrap() + 100_000;
    {
        let lib = s.library.lock().unwrap();
        let mut cur: Value = serde_json::from_str(&lib.get_setting("me.prefs").unwrap().unwrap()).unwrap();
        cur["updated_at"] = json!(local_ahead_at);
        cur.as_object_mut().unwrap().remove("smart_collections");
        lib.set_setting("me.prefs", &cur.to_string()).unwrap();
    }
    let phone_wrote_at = local_ahead_at - 50_000;
    h.hs.files.lock().unwrap().insert(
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
    let after2: Value = serde_json::from_slice(h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert_eq!(
        after2["smart_collections"], remote_smart,
        "local-newer prefs preserves remote smart_collections via shared merge: {after2}"
    );

    h.server.shutdown();
}

#[tokio::test]
async fn owner_smart_collections_sync_clean_feeds_migrate_legacy_and_survive_offline() {
    use pm_pubky::homeserver::PREFS_PATH;
    use std::sync::atomic::Ordering;

    let h = mem_hs_support::start_mem_hs().await;

    // Legacy Node A: already has old `smart.legacy1` and `smart.legacy2` (no `updated_at`), and
    // another `smart.legacy_sug` (reach = suggested) before upgrading.
    let dir_a = tempfile::tempdir().unwrap();
    let s_a = node(dir_a.path());
    {
        let lib = s_a.library.lock().unwrap();
        lib.set_setting(
            "smart.legacy1",
            &json!({
                "id": "legacy1",
                "name": "Legacy One",
                "reach": "me",
                "tags": ["ambient"],
                "match": "any"
            })
            .to_string(),
        )
        .unwrap();
        lib.set_setting(
            "smart.legacy2",
            &json!({
                "id": "legacy2",
                "name": "Legacy Two Old",
                "reach": "me",
                "tags": ["dub"],
                "match": "any"
            })
            .to_string(),
        )
        .unwrap();
        lib.set_setting(
            "smart.legacy_sug",
            &json!({
                "id": "legacy_sug",
                "name": "Local Suggested",
                "reach": "suggested",
                "tags": ["jazz"],
                "match": "any"
            })
            .to_string(),
        )
        .unwrap();
    }

    // Remote prefs.json already has a phone edit for `legacy2`, a phone collection `sc_phone`, and
    // an unknown future entry `future_v9`.
    let phone_ts = pm_pubky::ids::now_micros() + 1_000_000;
    h.hs.files.lock().unwrap().insert(
        PREFS_PATH.to_string(),
        serde_json::to_vec(&json!({
            "version": 1,
            "updated_at": 10_000,
            "smart_collections": {
                "legacy2": {
                    "id": "legacy2",
                    "name": "Phone Edited Legacy Two",
                    "reach": "me",
                    "tags": ["dub", "techno"],
                    "match": "any",
                    "updated_at": phone_ts
                },
                "sc_phone": {
                    "id": "sc_phone",
                    "name": "From Phone",
                    "reach": "me",
                    "tags": ["house"],
                    "match": "any",
                    "updated_at": phone_ts
                },
                "future_v9": {
                    "future": true,
                    "v": 9
                }
            }
        }))
        .unwrap(),
    );

    let sync_a = mem_hs_support::attach(&h, &s_a).await;
    let app_a = router(s_a.clone());

    // 1. Opening smart collections adopts legacy1/legacy2 (ts 1), lets Phone's newer legacy2 win,
    // uploads legacy1, keeps legacy_sug local-only, and keeps future_v9 byte-for-byte.
    let (st, list_a) = call(&app_a, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_a}");
    let items_a = list_a.as_array().unwrap();
    let by_id = |id: &str| items_a.iter().find(|x| x["id"] == id).cloned();
    assert_eq!(by_id("legacy1").unwrap()["name"], "Legacy One");
    assert_eq!(by_id("legacy2").unwrap()["name"], "Phone Edited Legacy Two");
    assert_eq!(by_id("sc_phone").unwrap()["name"], "From Phone");
    assert_eq!(by_id("legacy_sug").unwrap()["reach"], "suggested");

    let remote_after_1: Value =
        serde_json::from_slice(h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    let sc1 = remote_after_1["smart_collections"].as_object().unwrap();
    assert_eq!(sc1["legacy1"]["name"], "Legacy One");
    assert_eq!(sc1["legacy2"]["name"], "Phone Edited Legacy Two");
    assert_eq!(sc1["sc_phone"]["name"], "From Phone");
    assert_eq!(sc1["future_v9"], json!({ "future": true, "v": 9 }));
    assert!(
        !sc1.contains_key("legacy_sug"),
        "suggested smart collection stays off prefs.json: {remote_after_1}"
    );

    // 2. Node A creates a network smart collection (`wot`), verifies feed written and settings.json
    // carries `smart.<id>` compatibility copy for older nodes, while suggested stays out of both.
    let (st, net_sc) = call(
        &app_a,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({
            "name": "Wot Dub",
            "reach": "wot",
            "tags": ["dub"],
            "match": "any"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{net_sc}");
    let net_id = net_sc["id"].as_str().unwrap().to_string();
    let feed_id = net_sc["feed"]["id"].as_str().unwrap().to_string();
    let feed_path =
        h.hs.files
            .lock()
            .unwrap()
            .keys()
            .find(|k| k.starts_with("/priv/music/v1/feeds/") && k.contains(&feed_id))
            .cloned()
            .unwrap_or_else(|| {
                panic!(
                    "feed written for {feed_id}; keys: {:?}",
                    h.hs.files.lock().unwrap().keys().collect::<Vec<_>>()
                )
            });

    sync_a.backup_settings(&s_a).await.unwrap();
    let settings_bytes =
        h.hs.files
            .lock()
            .unwrap()
            .get("/priv/pubky.music/settings.json")
            .unwrap()
            .clone();
    let settings_json: Value = serde_json::from_slice(&settings_bytes).unwrap();
    assert!(
        settings_json["settings"].get(format!("smart.{net_id}")).is_some(),
        "older-node settings copy still keeps synced smart collection"
    );
    assert!(
        settings_json["settings"].get("smart.legacy_sug").is_none(),
        "suggested smart collection stays off settings.json"
    );

    // 3. Node A pins a song and switches legacy1 `me -> suggested` -> tombstone goes to prefs.json,
    // and then switching `suggested -> me` later re-shares it past the tombstone.
    let pin_uri = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
    let (st, pinned) = call(
        &app_a,
        OWNER,
        "POST",
        &format!("/v1/smart/{net_id}/pin"),
        Some(json!({ "uri": pin_uri })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pinned}");
    assert_eq!(pinned["pinned"][0], pin_uri);

    let (st, sug_upd) = call(
        &app_a,
        OWNER,
        "PUT",
        "/v1/smart/legacy1",
        Some(
            json!({ "name": "Legacy One Local", "reach": "suggested", "tags": ["ambient"], "match": "any" }),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sug_upd}");
    let remote_after_sug: Value =
        serde_json::from_slice(h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert!(
        remote_after_sug["smart_collections"]["legacy1"]
            .get("deleted_at")
            .is_some(),
        "switching to suggested tombstones prefs.json: {remote_after_sug}"
    );

    let (st, reshared) = call(
        &app_a,
        OWNER,
        "PUT",
        "/v1/smart/legacy1",
        Some(json!({ "name": "Legacy One Back", "reach": "me", "tags": ["ambient"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reshared}");
    let remote_after_reshare: Value =
        serde_json::from_slice(h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert_eq!(
        remote_after_reshare["smart_collections"]["legacy1"]["name"],
        "Legacy One Back"
    );
    assert!(remote_after_reshare["smart_collections"]["legacy1"]
        .get("deleted_at")
        .is_none());

    // 4. Remote phone deletes `net_sc`: next Node A list drops `net_sc` AND deletes its remote feed.
    {
        let mut guard = h.hs.files.lock().unwrap();
        let mut prefs: Value = serde_json::from_slice(guard.get(PREFS_PATH).unwrap()).unwrap();
        let net_at = prefs["smart_collections"][&net_id]["updated_at"]
            .as_i64()
            .unwrap();
        prefs["smart_collections"][&net_id] = json!({ "deleted_at": net_at + 1000 });
        prefs["updated_at"] = json!(prefs["updated_at"].as_u64().unwrap() + 100);
        guard.insert(PREFS_PATH.to_string(), serde_json::to_vec(&prefs).unwrap());
    }
    let (st, list_after_del) = call(&app_a, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_after_del}");
    assert!(
        !list_after_del
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["id"] == net_id),
        "remotely tombstoned smart collection is removed from node"
    );
    assert!(
        !h.hs.files.lock().unwrap().contains_key(&feed_path),
        "feed removed after remote tombstone"
    );

    // 5. Restoring/taking in stale `settings.json` containing deleted `smart.<net_id>` NEVER resurrects it.
    h.hs.files
        .lock()
        .unwrap()
        .insert("/priv/pubky.music/settings.json".to_string(), settings_bytes);
    sync_a.restore_settings(&s_a, false).await.unwrap();
    let (st, list_after_restore) = call(&app_a, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !list_after_restore
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["id"] == net_id),
        "deleted smart collection never resurrects from stale settings.json"
    );

    // 6. Homeserver down during local create & delete: succeeds locally and uploads once back online.
    h.hs.down.store(true, Ordering::SeqCst);
    let (st, off_sc) = call(
        &app_a,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "Offline Mix", "reach": "me", "tags": ["soul"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{off_sc}");
    let off_id = off_sc["id"].as_str().unwrap().to_string();
    let (st, del_resp) = call(&app_a, OWNER, "DELETE", "/v1/smart/sc_phone", None).await;
    assert_eq!(st, StatusCode::OK, "{del_resp}");

    // Bring homeserver back; second node B sees Offline Mix and tombstone for sc_phone after A syncs.
    h.hs.down.store(false, Ordering::SeqCst);
    let (st, _) = call(&app_a, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK);

    let dir_b = tempfile::tempdir().unwrap();
    let s_b = node(dir_b.path());
    mem_hs_support::attach(&h, &s_b).await;
    let app_b = router(s_b.clone());
    let (st, list_b) = call(&app_b, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_b}");
    let ids_b: Vec<&str> = list_b
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|x| x["id"].as_str())
        .collect();
    assert!(
        ids_b.contains(&off_id.as_str()),
        "offline create uploaded: {ids_b:?}"
    );
    assert!(
        !ids_b.contains(&"sc_phone"),
        "offline delete stayed deleted: {ids_b:?}"
    );
    assert!(
        !ids_b.contains(&net_id.as_str()),
        "remote delete stayed deleted: {ids_b:?}"
    );
    assert!(
        !ids_b.contains(&"legacy_sug"),
        "suggested never leaked to B: {ids_b:?}"
    );

    h.server.shutdown();
}

#[tokio::test]
async fn owner_account_switch_a_b_a_isolates_smart_collections_and_prefs() {
    use pm_pubky::homeserver::PREFS_PATH;
    use std::sync::atomic::Ordering;

    let h_a = mem_hs_support::start_mem_hs().await;
    let h_b = mem_hs_support::start_mem_hs().await;

    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    let app = router(s.clone());

    // 1. Owner A creates synced, suggested, and to-delete smart collections + personal prefs.
    let sync_a = mem_hs_support::attach(&h_a, &s).await;
    let (st, a_keep) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "A Synced", "reach": "me", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{a_keep}");
    let a_keep_id = a_keep["id"].as_str().unwrap().to_string();

    let (st, a_sug) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "A Local Sug", "reach": "suggested", "tags": ["jazz"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{a_sug}");
    let a_sug_id = a_sug["id"].as_str().unwrap().to_string();

    let (st, a_del) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "A Pending Del", "reach": "me", "tags": ["ambient"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{a_del}");
    let a_del_id = a_del["id"].as_str().unwrap().to_string();

    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "quality": { "tidal": "max" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Offline changes on A: pending delete of `a_del_id`, offline create, and offline pref update.
    h_a.hs.down.store(true, Ordering::SeqCst);
    let (st, _) = call(&app, OWNER, "DELETE", &format!("/v1/smart/{a_del_id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, a_off) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "A Offline", "reach": "me", "tags": ["soul"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{a_off}");
    let a_off_id = a_off["id"].as_str().unwrap().to_string();
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "appearance": { "colour_from": "art" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Seed B with an older prefs.json (timestamp 10) so A's newer local me.prefs.updated_at would
    // win any unpartitioned comparison.
    h_b.hs.files.lock().unwrap().insert(
        PREFS_PATH.to_string(),
        serde_json::to_vec(&json!({
            "version": 1,
            "updated_at": 10,
            "quality": { "qobuz": "cd" }
        }))
        .unwrap(),
    );

    // 2. Switch owner to B (`set_sync`), and open /v1/smart BEFORE any sync_once runs.
    let sync_b = mem_hs_support::attach(&h_b, &s).await;
    let (st, list_b) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_b}");
    assert!(
        list_b.as_array().unwrap().is_empty(),
        "B must not see A's smart collections before first sync: {list_b}"
    );
    let (st, prefs_b_view) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st, StatusCode::OK, "{prefs_b_view}");
    assert_eq!(prefs_b_view["quality"].get("tidal"), None, "{prefs_b_view}");
    assert_eq!(prefs_b_view["quality"]["qobuz"]["value"], "cd", "{prefs_b_view}");

    let (st, b_sc) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "B Own", "reach": "me", "tags": ["techno"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b_sc}");
    let b_sc_id = b_sc["id"].as_str().unwrap().to_string();

    sync_b.sync(&s.library).await.unwrap();
    sync_b.backup_settings(&s).await.unwrap();

    let b_prefs: Value =
        serde_json::from_slice(h_b.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    let b_sc_map = b_prefs["smart_collections"].as_object().unwrap();
    assert!(b_sc_map.contains_key(&b_sc_id), "{b_prefs}");
    assert!(
        !b_sc_map.contains_key(&a_keep_id),
        "A's sc leaked into B's prefs.json: {b_prefs}"
    );
    assert!(
        !b_sc_map.contains_key(&a_sug_id),
        "A's sug leaked into B's prefs.json: {b_prefs}"
    );
    assert!(
        !b_sc_map.contains_key(&a_del_id),
        "A's tombstone leaked into B's prefs.json: {b_prefs}"
    );
    assert!(
        !b_sc_map.contains_key(&a_off_id),
        "A's offline leaked into B's prefs.json: {b_prefs}"
    );
    assert!(
        b_prefs["quality"].get("tidal").is_none(),
        "A's quality leaked to B: {b_prefs}"
    );

    let b_settings: Value = serde_json::from_slice(
        h_b.hs
            .files
            .lock()
            .unwrap()
            .get("/priv/pubky.music/settings.json")
            .unwrap(),
    )
    .unwrap();
    assert!(
        b_settings["settings"].get(format!("smart.{a_keep_id}")).is_none(),
        "A's smart.<id> leaked into B's settings.json: {b_settings}"
    );

    // 3. Switch back to A (still offline at first): A's own collections, local suggested, prefs,
    // and pending delete must still be there, without B's collection.
    let sync_a2 = mem_hs_support::attach(&h_a, &s).await;
    let _ = sync_a;
    let (st, list_a_off) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_a_off}");
    let ids_a_off: Vec<&str> = list_a_off
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|x| x["id"].as_str())
        .collect();
    assert!(ids_a_off.contains(&a_keep_id.as_str()), "{ids_a_off:?}");
    assert!(ids_a_off.contains(&a_sug_id.as_str()), "{ids_a_off:?}");
    assert!(ids_a_off.contains(&a_off_id.as_str()), "{ids_a_off:?}");
    assert!(!ids_a_off.contains(&a_del_id.as_str()), "{ids_a_off:?}");
    assert!(!ids_a_off.contains(&b_sc_id.as_str()), "{ids_a_off:?}");

    // Bring A's homeserver back online -> pending delete and offline create sync to A's prefs.json.
    h_a.hs.down.store(false, Ordering::SeqCst);
    sync_a2.sync(&s.library).await.unwrap();
    let (st, list_a_on) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_a_on}");
    let a_prefs: Value =
        serde_json::from_slice(h_a.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    let a_sc_map = a_prefs["smart_collections"].as_object().unwrap();
    assert!(a_sc_map.contains_key(&a_keep_id), "{a_prefs}");
    assert!(a_sc_map.contains_key(&a_off_id), "{a_prefs}");
    assert!(
        a_sc_map[&a_del_id].get("deleted_at").is_some(),
        "A's pending delete must survive A->B->A and upload to A's prefs.json: {a_prefs}"
    );
    assert!(
        !a_sc_map.contains_key(&b_sc_id),
        "B's sc leaked into A: {a_prefs}"
    );
    assert_eq!(a_prefs["quality"]["tidal"], "max", "{a_prefs}");
    assert_eq!(a_prefs["appearance"]["colour_from"], "art", "{a_prefs}");

    h_a.server.shutdown();
    h_b.server.shutdown();
}

#[tokio::test]
async fn damaged_owner_state_and_non_object_remote_prefs_are_never_overwritten() {
    use pm_pubky::homeserver::PREFS_PATH;
    use std::sync::atomic::Ordering;

    let h = mem_hs_support::start_mem_hs().await;
    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    mem_hs_support::attach(&h, &s).await;
    let app = router(s.clone());

    let (st, created) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "Fragile", "reach": "me", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    let sc_id = created["id"].as_str().unwrap().to_string();

    // 1. Delete offline so a pending tombstone sits in owner replication state, then corrupt it.
    h.hs.down.store(true, Ordering::SeqCst);
    let (st, _) = call(&app, OWNER, "DELETE", &format!("/v1/smart/{sc_id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    let owner_key = h.hs.owner.clone();
    let corrupted_smart_key = {
        let lib = s.library.lock().unwrap();
        let key = if lib
            .get_setting(&format!("smart_collections.owner.{owner_key}"))
            .unwrap()
            .is_some()
        {
            format!("smart_collections.owner.{owner_key}")
        } else {
            "smart_collections.owner".to_string()
        };
        lib.set_setting(&key, "{corrupt-smart").unwrap();
        key
    };
    h.hs.down.store(false, Ordering::SeqCst);

    let (st, _) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(
        st,
        StatusCode::INTERNAL_SERVER_ERROR,
        "damaged owner state must error"
    );
    assert_eq!(
        s.library
            .lock()
            .unwrap()
            .get_setting(&corrupted_smart_key)
            .unwrap()
            .as_deref(),
        Some("{corrupt-smart"),
        "damaged owner state must not be overwritten"
    );

    // 2. Corrupt me.prefs & smart_feeds.gone -> GET/PUT /v1/me/prefs must fail without overwriting.
    {
        let lib = s.library.lock().unwrap();
        lib.delete_setting(&corrupted_smart_key).unwrap();
        lib.set_setting("me.prefs", "{corrupt-prefs").unwrap();
    }
    let (st, _) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "quality": { "tidal": "high" } })),
    )
    .await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        s.library
            .lock()
            .unwrap()
            .get_setting("me.prefs")
            .unwrap()
            .as_deref(),
        Some("{corrupt-prefs")
    );

    // 3. Valid remote prefs.json with non-object `smart_collections: []` must never be overwritten,
    // even by PUT /v1/me/prefs or POST /v1/smart.
    {
        let lib = s.library.lock().unwrap();
        lib.delete_setting("me.prefs").unwrap();
    }
    let non_obj_bytes = serde_json::to_vec(&json!({
        "version": 2,
        "updated_at": 100,
        "smart_collections": ["newer-format"]
    }))
    .unwrap();
    h.hs.files
        .lock()
        .unwrap()
        .insert(PREFS_PATH.to_string(), non_obj_bytes.clone());

    let (st, _) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "New Local", "reach": "me", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, p_res) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "quality": { "tidal": "max" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p_res}");
    assert_eq!(p_res["saved_on"], "node", "{p_res}");
    assert_eq!(
        h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap(),
        &non_obj_bytes,
        "non-object smart_collections on remote prefs.json must never be overwritten"
    );

    h.server.shutdown();
}

#[tokio::test]
async fn owner_reshare_after_tombstone_beats_stale_remote_live_copy() {
    use pm_pubky::homeserver::PREFS_PATH;
    use std::sync::atomic::Ordering;

    let h = mem_hs_support::start_mem_hs().await;
    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    mem_hs_support::attach(&h, &s).await;
    let app = router(s.clone());

    let (st, created) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "Original", "reach": "me", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    let sc_id = created["id"].as_str().unwrap().to_string();

    // Capture a stale remote snapshot where `sc_id` was live at an older timestamp.
    let stale_prefs_bytes = h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap().clone();

    // 1. Downgrade to `suggested` -> syncs tombstone (500-equivalent) into prefs.json and retires
    //    it into owner `extra`.
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        &format!("/v1/smart/{sc_id}"),
        Some(json!({ "name": "Original", "reach": "suggested", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK);

    // 2. Re-share as `me` offline (600-equivalent > tombstone) while another device writes the
    //    stale live copy (200-equivalent) back onto prefs.json.
    h.hs.down.store(true, Ordering::SeqCst);
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        &format!("/v1/smart/{sc_id}"),
        Some(json!({ "name": "Reshared", "reach": "me", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    h.hs.files
        .lock()
        .unwrap()
        .insert(PREFS_PATH.to_string(), stale_prefs_bytes);
    h.hs.down.store(false, Ordering::SeqCst);

    // 3. Merging and pushing must keep the local re-share (not drop it to the older tombstone).
    let (st, list) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list}");
    let item = list
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == sc_id)
        .unwrap_or_else(|| panic!("re-shared owner smart collection dropped: {list}"));
    assert_eq!(item["name"], "Reshared");
    assert_eq!(item.get("reach").and_then(|v| v.as_str()).unwrap_or("me"), "me");

    let remote_after: Value =
        serde_json::from_slice(h.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert_eq!(
        remote_after["smart_collections"][&sc_id]["name"], "Reshared",
        "remote prefs.json must keep re-shared owner collection: {remote_after}"
    );
    assert!(remote_after["smart_collections"][&sc_id]
        .get("deleted_at")
        .is_none());

    h.server.shutdown();
}

#[tokio::test]
async fn in_flight_owner_create_and_update_abort_cleanly_on_account_switch() {
    use pm_pubky::homeserver::PREFS_PATH;

    let h_a = mem_hs_support::start_mem_hs().await;
    let h_b = mem_hs_support::start_mem_hs().await;

    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    let app = router(s.clone());

    // 1. Owner A starts creating a network smart collection (`wot`), paused inside `sync_feed`.
    let _sync_a = mem_hs_support::attach(&h_a, &s).await;
    let (reached_create, release_create) =
        pm_api::test_hooks::arm(&format!("smart.sync_feed:{}", h_a.hs.owner));
    let app_req = app.clone();
    let create_task = tokio::spawn(async move {
        call(
            &app_req,
            OWNER,
            "POST",
            "/v1/smart",
            Some(json!({
                "name": "A InFlight Wot",
                "reach": "wot",
                "tags": ["dub"],
                "match": "any"
            })),
        )
        .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), reached_create)
        .await
        .expect("smart.sync_feed reached for create")
        .expect("reached_create channel");

    // Switch node to Owner B while A's create is in flight inside sync_feed!
    let _sync_b = mem_hs_support::attach(&h_b, &s).await;
    let _ = release_create.send(());

    let (st_create, resp_create) = create_task.await.unwrap();
    assert!(
        st_create.is_client_error() || st_create.is_server_error(),
        "stale owner A create after switch to B must fail, got {st_create}: {resp_create}"
    );

    // B's state, B's prefs.json, and B's gone feeds must have nothing of A.
    let (st_b, list_b) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st_b, StatusCode::OK, "{list_b}");
    assert!(
        list_b.as_array().unwrap().is_empty(),
        "A's in-flight collection leaked into B's /v1/smart: {list_b}"
    );
    assert!(
        h_b.hs.files.lock().unwrap().get(PREFS_PATH).is_none(),
        "A's in-flight collection wrote to B's prefs.json"
    );
    assert!(
        s.library
            .lock()
            .unwrap()
            .get_setting(&format!("smart_feeds.gone.{}", h_b.hs.owner))
            .unwrap()
            .is_none(),
        "A's orphaned feed leaked into B's gone queue"
    );

    // 2. Also check in-flight PUT /v1/smart/{id} when switching back from B -> A (or A -> B).
    let (st_b_post, b_item) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "B Initial", "reach": "me", "tags": ["techno"], "match": "any" })),
    )
    .await;
    assert_eq!(st_b_post, StatusCode::OK, "{b_item}");
    let b_id = b_item["id"].as_str().unwrap().to_string();

    let (reached_upd, release_upd) = pm_api::test_hooks::arm(&format!("smart.sync_feed:{}", h_b.hs.owner));
    let app_upd = app.clone();
    let b_id_upd = b_id.clone();
    let upd_task = tokio::spawn(async move {
        call(
            &app_upd,
            OWNER,
            "PUT",
            &format!("/v1/smart/{b_id_upd}"),
            Some(json!({
                "name": "B InFlight Wot",
                "reach": "wot",
                "tags": ["techno"],
                "match": "any"
            })),
        )
        .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), reached_upd)
        .await
        .expect("smart.sync_feed reached for update")
        .expect("reached_upd channel");

    // Switch back to Owner A while B's update is in flight inside sync_feed!
    let _sync_a2 = mem_hs_support::attach(&h_a, &s).await;
    let _ = release_upd.send(());

    let (st_upd, resp_upd) = upd_task.await.unwrap();
    assert!(
        st_upd.is_client_error() || st_upd.is_server_error(),
        "stale owner B update after switch to A must fail, got {st_upd}: {resp_upd}"
    );

    // Owner A must not have either the aborted A create OR B's updated collection.
    let (st_a, list_a) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st_a, StatusCode::OK, "{list_a}");
    assert!(
        list_a.as_array().unwrap().is_empty(),
        "aborted A create or B update leaked into A: {list_a}"
    );
    assert!(
        h_a.hs.files.lock().unwrap().get(PREFS_PATH).is_none(),
        "nothing leaked into A's prefs.json"
    );

    h_a.server.shutdown();
    h_b.server.shutdown();
}

#[tokio::test]
async fn in_flight_prefs_settle_does_not_leak_to_new_owner_on_account_switch() {
    use pm_pubky::homeserver::PREFS_PATH;

    let h_a = mem_hs_support::start_mem_hs().await;
    let h_b = mem_hs_support::start_mem_hs().await;

    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    let app = router(s.clone());

    // Owner A has a smart collection and preference in their homeserver + local state.
    let _sync_a = mem_hs_support::attach(&h_a, &s).await;
    let (st, a_sc) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "A Settle Leak", "reach": "me", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{a_sc}");
    let a_sc_id = a_sc["id"].as_str().unwrap().to_string();

    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "quality": { "tidal": "max" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Owner A starts `PUT /v1/me/prefs`, paused right after reading remote prefs.json.
    let (reached, release) = pm_api::test_hooks::arm(&format!("prefs.settle_after_remote:{}", h_a.hs.owner));
    let app_put = app.clone();
    let put_task = tokio::spawn(async move {
        call(
            &app_put,
            OWNER,
            "PUT",
            "/v1/me/prefs",
            Some(json!({ "appearance": { "colour_from": "art" } })),
        )
        .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), reached)
        .await
        .expect("prefs.settle_after_remote reached")
        .expect("reached channel");

    // Switch node to Owner B while A's settle_owner is in flight!
    let _sync_b = mem_hs_support::attach(&h_b, &s).await;
    let _ = release.send(());

    let (st_put, resp_put) = put_task.await.unwrap();
    assert!(
        st_put.is_client_error() || st_put.is_server_error(),
        "stale owner A PUT /v1/me/prefs after switch to B must fail, got {st_put}: {resp_put}"
    );

    // B's prefs, B's prefs.json, and B's smart collections must have nothing from A.
    let (st_b_prefs, b_prefs_view) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st_b_prefs, StatusCode::OK, "{b_prefs_view}");
    assert_eq!(b_prefs_view["quality"].get("tidal"), None, "{b_prefs_view}");
    assert_eq!(
        b_prefs_view["appearance"]["colour_from"]["value"], "source",
        "{b_prefs_view}"
    );
    let (st_b_smart, b_smart) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st_b_smart, StatusCode::OK, "{b_smart}");
    assert!(
        !b_smart.as_array().unwrap().iter().any(|x| x["id"] == a_sc_id),
        "A's collection leaked to B during settle: {b_smart}"
    );
    assert!(
        h_b.hs.files.lock().unwrap().get(PREFS_PATH).is_none(),
        "nothing from A written to B's prefs.json"
    );

    h_a.server.shutdown();
    h_b.server.shutdown();
}

#[tokio::test]
async fn in_flight_delete_and_downgrade_keep_collection_feed_and_empty_gone_queue_on_account_switch() {
    let h_a = mem_hs_support::start_mem_hs().await;
    let h_b = mem_hs_support::start_mem_hs().await;

    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    let app = router(s.clone());

    // Owner A creates two network smart collections (`wot`), each with its own feed on A's homeserver.
    let _sync_a = mem_hs_support::attach(&h_a, &s).await;
    let (st1, c1) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "A Feed Delete", "reach": "wot", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st1, StatusCode::OK, "{c1}");
    let id1 = c1["id"].as_str().unwrap().to_string();
    let feed1_id = c1["feed"]["id"].as_str().unwrap().to_string();
    let feed1_path = h_a
        .hs
        .files
        .lock()
        .unwrap()
        .keys()
        .find(|k| k.starts_with("/priv/music/v1/feeds/") && k.contains(&feed1_id))
        .cloned()
        .expect("feed1 written on A's homeserver");

    let (st2, c2) = call(
        &app,
        OWNER,
        "POST",
        "/v1/smart",
        Some(json!({ "name": "A Feed Downgrade", "reach": "wot", "tags": ["jazz"], "match": "any" })),
    )
    .await;
    assert_eq!(st2, StatusCode::OK, "{c2}");
    let id2 = c2["id"].as_str().unwrap().to_string();
    let feed2_id = c2["feed"]["id"].as_str().unwrap().to_string();
    let feed2_path = h_a
        .hs
        .files
        .lock()
        .unwrap()
        .keys()
        .find(|k| k.starts_with("/priv/music/v1/feeds/") && k.contains(&feed2_id))
        .cloned()
        .expect("feed2 written on A's homeserver");

    // 1. Hold DELETE /v1/smart/{id1} before the local save, switch to B, release -> 409.
    let (reached_del, release_del) =
        pm_api::test_hooks::arm(&format!("smart.delete_before_save:{}", h_a.hs.owner));
    let app_del = app.clone();
    let id1_req = id1.clone();
    let del_task =
        tokio::spawn(
            async move { call(&app_del, OWNER, "DELETE", &format!("/v1/smart/{id1_req}"), None).await },
        );
    tokio::time::timeout(std::time::Duration::from_secs(5), reached_del)
        .await
        .expect("smart.delete_before_save reached")
        .expect("reached_del channel");

    let _sync_b = mem_hs_support::attach(&h_b, &s).await;
    let _ = release_del.send(());

    let (st_del, resp_del) = del_task.await.unwrap();
    assert_eq!(
        st_del,
        StatusCode::CONFLICT,
        "aborted DELETE after switch to B must return 409: {resp_del}"
    );
    assert!(
        s.library
            .lock()
            .unwrap()
            .get_setting(&format!("smart_feeds.gone.{}", h_a.hs.owner))
            .unwrap()
            .is_none(),
        "aborted DELETE must leave A's gone queue empty"
    );

    // Switch back to A and verify c1 + feed1 are intact and gone queue is still empty.
    let sync_a2 = mem_hs_support::attach(&h_a, &s).await;
    let (st_list1, list1) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st_list1, StatusCode::OK, "{list1}");
    let item1 = list1
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == id1)
        .unwrap_or_else(|| panic!("collection {id1} missing after aborted DELETE: {list1}"));
    assert_eq!(item1["feed"]["id"], feed1_id, "{item1}");
    assert!(
        h_a.hs.files.lock().unwrap().contains_key(&feed1_path),
        "feed1 must remain on A's homeserver after aborted DELETE"
    );
    assert!(
        s.library
            .lock()
            .unwrap()
            .get_setting(&format!("smart_feeds.gone.{}", h_a.hs.owner))
            .unwrap()
            .is_none(),
        "A's gone queue must remain empty after returning to A"
    );

    // 2. Hold PUT /v1/smart/{id2} (wot -> me) before the local save, switch to B, release -> 409.
    let (reached_down, release_down) = pm_api::test_hooks::arm(&format!("smart.sync_feed:{}", h_a.hs.owner));
    let app_down = app.clone();
    let id2_req = id2.clone();
    let down_task = tokio::spawn(async move {
        call(
            &app_down,
            OWNER,
            "PUT",
            &format!("/v1/smart/{id2_req}"),
            Some(json!({ "name": "A Feed Downgrade", "reach": "me", "tags": ["jazz"], "match": "any" })),
        )
        .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), reached_down)
        .await
        .expect("smart.sync_feed reached for downgrade")
        .expect("reached_down channel");

    let _sync_b2 = mem_hs_support::attach(&h_b, &s).await;
    let _ = release_down.send(());

    let (st_down, resp_down) = down_task.await.unwrap();
    assert_eq!(
        st_down,
        StatusCode::CONFLICT,
        "aborted network->me PUT after switch to B must return 409: {resp_down}"
    );
    assert!(
        s.library
            .lock()
            .unwrap()
            .get_setting(&format!("smart_feeds.gone.{}", h_a.hs.owner))
            .unwrap()
            .is_none(),
        "aborted network->me PUT must leave A's gone queue empty"
    );

    // Switch back to A, run sync + list, and verify both c2 and feed2 are still intact.
    let sync_a3 = mem_hs_support::attach(&h_a, &s).await;
    let _ = sync_a2;
    sync_a3.sync(&s.library).await.unwrap();
    let (st_list2, list2) = call(&app, OWNER, "GET", "/v1/smart", None).await;
    assert_eq!(st_list2, StatusCode::OK, "{list2}");
    let item2 = list2
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == id2)
        .unwrap_or_else(|| panic!("collection {id2} missing after aborted downgrade: {list2}"));
    assert_eq!(item2["reach"], "wot", "{item2}");
    assert_eq!(item2["feed"]["id"], feed2_id, "{item2}");
    assert!(
        h_a.hs.files.lock().unwrap().contains_key(&feed2_path),
        "feed2 must remain on A's homeserver after aborted downgrade"
    );
    assert!(
        s.library
            .lock()
            .unwrap()
            .get_setting(&format!("smart_feeds.gone.{}", h_a.hs.owner))
            .unwrap()
            .is_none(),
        "A's gone queue must still be empty"
    );

    h_a.server.shutdown();
    h_b.server.shutdown();
}

#[tokio::test]
async fn signed_out_in_flight_prefs_put_aborts_after_other_owner_sign_in_and_out_while_unconfigured_node_saves(
) {
    use pm_pubky::homeserver::PREFS_PATH;

    // 1. A node that has never had a Pubky account must still save preferences locally.
    let fresh_dir = tempfile::tempdir().unwrap();
    let s_fresh = node(fresh_dir.path());
    let app_fresh = router(s_fresh.clone());
    let (st_fresh, res_fresh) = call(
        &app_fresh,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "quality": { "tidal": "max" } })),
    )
    .await;
    assert_eq!(
        st_fresh,
        StatusCode::OK,
        "unconfigured node must save: {res_fresh}"
    );
    assert_eq!(res_fresh["saved_on"], "node", "{res_fresh}");
    assert_eq!(res_fresh["quality"]["tidal"]["value"], "max", "{res_fresh}");

    // 2. Signed out with A last: PUT held between settle and store, B signs in and out, release -> 409.
    let h_a = mem_hs_support::start_mem_hs().await;
    let h_b = mem_hs_support::start_mem_hs().await;

    let dir = tempfile::tempdir().unwrap();
    let s = node(dir.path());
    let app = router(s.clone());

    let _sync_a = mem_hs_support::attach(&h_a, &s).await;
    let (st_a, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "quality": { "tidal": "high" } })),
    )
    .await;
    assert_eq!(st_a, StatusCode::OK);

    let _sync_b = mem_hs_support::attach(&h_b, &s).await;
    let (st_b, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/me/prefs",
        Some(json!({ "quality": { "qobuz": "cd" } })),
    )
    .await;
    assert_eq!(st_b, StatusCode::OK);

    // Switch back to A, then sign out so A is the last owner while signed out.
    let _sync_a2 = mem_hs_support::attach(&h_a, &s).await;
    s.set_sync(None);

    let (reached, release) = pm_api::test_hooks::arm(&format!("prefs.put_before_store:{}", h_a.hs.owner));
    let app_put = app.clone();
    let put_task = tokio::spawn(async move {
        call(
            &app_put,
            OWNER,
            "PUT",
            "/v1/me/prefs",
            Some(json!({ "appearance": { "colour_from": "art" } })),
        )
        .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), reached)
        .await
        .expect("prefs.put_before_store reached")
        .expect("reached channel");

    // While A's signed-out PUT is paused between settle and store, B signs in and signs out again.
    let _sync_b2 = mem_hs_support::attach(&h_b, &s).await;
    s.set_sync(None);
    let _ = release.send(());

    let (st_put, resp_put) = put_task.await.unwrap();
    assert_eq!(
        st_put,
        StatusCode::CONFLICT,
        "signed-out PUT from A after B signed in and out must return 409: {resp_put}"
    );

    // B's settings (while signed out and after B signs back in) must remain untouched.
    let (st_b_out, view_b_out) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st_b_out, StatusCode::OK, "{view_b_out}");
    assert_eq!(view_b_out["quality"].get("tidal"), None, "{view_b_out}");
    assert_eq!(view_b_out["quality"]["qobuz"]["value"], "cd", "{view_b_out}");
    assert_eq!(
        view_b_out["appearance"]["colour_from"]["value"], "source",
        "{view_b_out}"
    );

    let _sync_b3 = mem_hs_support::attach(&h_b, &s).await;
    let (st_b_in, view_b_in) = call(&app, OWNER, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st_b_in, StatusCode::OK, "{view_b_in}");
    assert_eq!(view_b_in["quality"].get("tidal"), None, "{view_b_in}");
    assert_eq!(view_b_in["quality"]["qobuz"]["value"], "cd", "{view_b_in}");
    assert_eq!(
        view_b_in["appearance"]["colour_from"]["value"], "source",
        "{view_b_in}"
    );
    let b_prefs: Value =
        serde_json::from_slice(h_b.hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
    assert!(b_prefs["quality"].get("tidal").is_none(), "{b_prefs}");
    assert!(b_prefs["appearance"].get("colour_from").is_none(), "{b_prefs}");

    h_a.server.shutdown();
    h_b.server.shutdown();
}
