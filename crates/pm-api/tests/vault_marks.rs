//! Regression tests for damaged `marks.json` failing closed while staying recoverable via
//! key rotation (`POST /v1/vault/new-key`), runnable offline with a local fake homeserver.

use axum::body::Body;
use axum::extract::State;
use axum::http::{Method, Request, StatusCode};
use axum::response::IntoResponse;
use axum::Router;
use http_body_util::BodyExt;
use pm_api::sync::PubkySync;
use pm_api::{router, NodeSettings, NodeState};
use pm_audio::PipelineConfig;
use pm_library::Library;
use pm_pubky::config::PmPubkyConfig;
use pm_pubky::homeserver::NodeHomeserver;
use pm_pubky::Network;
use pm_zones::OutputRegistry;
use pubky::pkarr::dns::rdata::SVCB;
use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
use pubky::{GrantClaims, Keypair, Pubky, PubkyHttpClient};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tower::ServiceExt;

struct FakeHs {
    homeserver_z32: String,
    bearers: Mutex<HashMap<String, String>>,
    files: Mutex<HashMap<String, Vec<u8>>>,
}

async fn hs_answer(State(hs): State<Arc<FakeHs>>, req: Request<Body>) -> impl IntoResponse {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    if path == "/info" {
        return axum::Json(json!({"features": []})).into_response();
    }
    if method == Method::POST && path == "/auth/grant/session" {
        let bytes = req.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        let grant_jws = body["grant"].as_str().unwrap();
        let claims = GrantClaims::decode(grant_jws).unwrap();
        let owner = claims.iss.z32();
        let bearer = format!("bearer-{}", claims.jti);
        hs.bearers.lock().unwrap().insert(bearer.clone(), owner.clone());
        return axum::Json(json!({
            "token": bearer,
            "session": {
                "homeserver": hs.homeserver_z32,
                "pubky": owner,
                "client_id": claims.client_id,
                "capabilities": claims.caps,
                "grant_id": claims.jti,
                "token_expires_at": claims.exp,
                "grant_expires_at": claims.exp,
                "created_at": claims.iat,
            }
        }))
        .into_response();
    }

    let bearer_owner = req
        .headers()
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .and_then(|tok| hs.bearers.lock().unwrap().get(tok).cloned());

    if method == Method::PUT {
        let Some(owner) = bearer_owner else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        let bytes = req.into_body().collect().await.unwrap().to_bytes().to_vec();
        hs.files.lock().unwrap().insert(format!("{owner}:{path}"), bytes);
        return StatusCode::CREATED.into_response();
    }

    if method == Method::DELETE {
        let Some(owner) = bearer_owner else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        let key = format!("{owner}:{path}");
        return match hs.files.lock().unwrap().remove(&key) {
            Some(_) => StatusCode::NO_CONTENT.into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        };
    }

    if method == Method::GET {
        let owner_from_pubky_host = req
            .headers()
            .get("pubky-host")
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.split('.').next())
            .filter(|k| k.len() == 52)
            .map(str::to_string);
        let owner = bearer_owner.or(owner_from_pubky_host);
        let Some(owner) = owner else {
            return StatusCode::NOT_FOUND.into_response();
        };
        if path.ends_with('/') {
            let prefix = format!("{owner}:{path}");
            let files = hs.files.lock().unwrap();
            let mut entries: Vec<String> = files
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .map(|k| {
                    let p = k.strip_prefix(&format!("{owner}:")).unwrap();
                    format!("pubky://{owner}{p}\n")
                })
                .collect();
            entries.sort();
            return if entries.is_empty() {
                StatusCode::NOT_FOUND.into_response()
            } else {
                entries.concat().into_response()
            };
        }
        let key = format!("{owner}:{path}");
        return match hs.files.lock().unwrap().get(&key).cloned() {
            Some(b) => b.into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        };
    }

    StatusCode::METHOD_NOT_ALLOWED.into_response()
}

struct Env {
    node: Arc<NodeState>,
    hs: Arc<FakeHs>,
    server: axum_server::Handle<std::net::SocketAddr>,
    _relay: http_relay::HttpRelay,
    dir: tempfile::TempDir,
}

impl Drop for Env {
    fn drop(&mut self) {
        self.server.shutdown();
    }
}

impl Env {
    async fn new() -> Self {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let owner_kp = Keypair::random();
        let hs_kp = Keypair::random();
        let hs = Arc::new(FakeHs {
            homeserver_z32: hs_kp.public_key().z32(),
            bearers: Mutex::new(HashMap::new()),
            files: Mutex::new(HashMap::new()),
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
        let app = Router::new().fallback(hs_answer).with_state(hs.clone());
        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .handle(handle)
                .serve(app.into_make_service())
                .await
                .unwrap();
        });
        tokio::time::timeout(Duration::from_secs(5), server.listening())
            .await
            .unwrap()
            .unwrap();

        let cache = Arc::new(InMemoryCache::new(NonZeroUsize::new(8).unwrap()));
        let mut target = SVCB::new(1, "localhost".try_into().unwrap());
        target.set_port(port);
        let hs_packet = SignedPacket::builder()
            .https(".".try_into().unwrap(), target, 3600)
            .sign(&hs_kp)
            .unwrap();
        cache.put(&hs_packet.public_key().into(), &hs_packet);

        let owner_pkt = SignedPacket::builder()
            .https(
                "_pubky".try_into().unwrap(),
                SVCB::new(0, hs_kp.public_key().z32().as_str().try_into().unwrap()),
                3600,
            )
            .sign(&owner_kp)
            .unwrap();
        cache.put(&owner_pkt.public_key().into(), &owner_pkt);

        let mut builder = PubkyHttpClient::builder();
        builder.pkarr(|b| {
            b.no_default_network()
                .bootstrap(&["127.0.0.1:1"])
                .cache(cache.clone())
        });
        builder
            .add_root_certificates_pem(cert.cert.pem().as_bytes())
            .unwrap();
        let pubky = Pubky::with_client(builder.build().unwrap());

        let relay = http_relay::HttpRelay::builder().http_port(0).run().await.unwrap();
        let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), Network::Testnet)
            .with_auth_relay(relay.local_url().join("inbox").unwrap());
        let flow = homeserver.start_login("vault-marks-test").unwrap();
        let signer = pubky.signer(owner_kp);
        let url = flow.url().to_string();
        let (approved, session) = tokio::join!(signer.approve_auth(&url), flow.await_approval());
        approved.unwrap();
        let session = session.unwrap();

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        let cfg = PmPubkyConfig {
            user_agent_contact: "test@example.org".into(),
            network: Network::Testnet,
            ..Default::default()
        };
        let node = NodeState::new(
            NodeSettings {
                name: "vault-marks-test".into(),
                version: "0".into(),
                db_path: db.clone(),
                scan_folders: vec![],
                art_dir: dir.path().join("art"),
                mirror_dir: dir.path().join("mirror"),
                pipeline: PipelineConfig::default(),
                token: Some("owner-secret".into()),
                subsonic_user: "pubky".into(),
                pubky: cfg,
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
        node.set_homeserver(homeserver.clone());
        let sync = Arc::new(PubkySync::from_session(homeserver, session));
        node.set_sync(Some(sync));
        Self {
            node,
            hs,
            server,
            _relay: relay,
            dir,
        }
    }
}

async fn call_owner(app: &Router, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut b = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", "Bearer owner-secret");
    let req = match body {
        Some(v) => b
            .header("content-type", "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => {
            let _ = &mut b;
            b.body(Body::empty()).unwrap()
        }
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let st = resp.status();
    let raw = resp.into_body().collect().await.unwrap().to_bytes();
    let v = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    (st, v)
}

#[tokio::test]
async fn corrupt_marks_file_fails_closed_until_new_key_resets_it() {
    let env = Env::new().await;
    let app = router(env.node.clone());

    let (st, reg) = call_owner(&app, "POST", "/v1/vault/register", None).await;
    assert_eq!(st, StatusCode::OK, "{reg}");
    env.node
        .library
        .lock()
        .unwrap()
        .set_setting("listenbrainz.account", r#"{"token":"fixture","user":"owner"}"#)
        .unwrap();
    let (st, sync) = call_owner(&app, "POST", "/v1/vault/sync", None).await;
    assert_eq!(st, StatusCode::OK, "{sync}");
    let remote_before = env.hs.files.lock().unwrap().clone();
    assert!(
        remote_before.keys().any(|k| k.contains("listenbrainz")),
        "expected synced sign-in in fake homeserver: {:?}",
        remote_before.keys().collect::<Vec<_>>()
    );

    // Seed a valid marks file, then corrupt it.
    let vault_dir = env.dir.path().join("vault");
    let marks_path = vault_dir.join("marks.json");
    std::fs::create_dir_all(&vault_dir).unwrap();
    std::fs::write(&marks_path, b"{not valid json").unwrap();

    // Status stays readable (UI shows devices_problem rather than breaking), sync and take fail closed,
    // and the damaged file stays untouched on disk.
    let (st, view) = call_owner(&app, "GET", "/v1/vault", None).await;
    assert_eq!(st, StatusCode::OK, "{view}");
    assert!(view["devices_problem"].is_string(), "{view}");

    let (st, take_err) = call_owner(
        &app,
        "POST",
        "/v1/vault/sync",
        Some(json!({"service": "tidal", "take": "vault"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{take_err}");
    assert_eq!(std::fs::read(&marks_path).unwrap(), b"{not valid json");

    let (st, wipe_err) = call_owner(&app, "POST", "/v1/vault/sign-out-everywhere", None).await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR, "{wipe_err}");
    assert_eq!(
        *env.hs.files.lock().unwrap(),
        remote_before,
        "corrupt marks.json must fail sign-out-everywhere before mutating the remote vault"
    );
    assert_eq!(std::fs::read(&marks_path).unwrap(), b"{not valid json");

    let (st, sync_res) = call_owner(&app, "POST", "/v1/vault/sync", None).await;
    assert_eq!(st, StatusCode::OK, "{sync_res}");
    assert!(!sync_res["failed"].as_array().unwrap().is_empty(), "{sync_res}");
    assert_eq!(std::fs::read(&marks_path).unwrap(), b"{not valid json");

    // Rotating the vault key moves the damaged marks file aside and lets sync resume cleanly.
    let (st, rotated) = call_owner(&app, "POST", "/v1/vault/new-key", Some(json!({"confirm": true}))).await;
    assert_eq!(st, StatusCode::OK, "{rotated}");
    assert_eq!(rotated["registered"], json!(true), "{rotated}");
    assert!(
        std::fs::read_dir(&vault_dir).unwrap().any(|e| {
            e.unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("marks.json.damaged-")
        }),
        "expected damaged marks backup"
    );

    let (st, sync_after) = call_owner(&app, "POST", "/v1/vault/sync", None).await;
    assert_eq!(st, StatusCode::OK, "{sync_after}");
    assert_eq!(sync_after["failed"], json!([]), "{sync_after}");
}
