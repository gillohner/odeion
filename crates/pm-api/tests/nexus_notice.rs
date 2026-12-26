//! Wiring tests for Nexus ingest notices (`NodeHomeserver::write_object` -> `NexusNotice`).
//! Uses a local fake HTTPS homeserver and a local stand-in Nexus on `127.0.0.1`.

use axum::body::Body;
use axum::extract::{Path as AxumPath, Request, State};
use axum::http::{Method, StatusCode};
use axum::response::IntoResponse;
use axum::routing::any;
use http_body_util::BodyExt;
use pm_api::sync::PubkySync;
use pm_api::{router, NodeSettings, NodeState};
use pm_library::Library;
use pm_pubky::homeserver::{NodeHomeserver, LOGIN_CAPABILITIES};
use pm_pubky::{Network, PmPubkyConfig};
use pm_zones::OutputRegistry;
use pubky::pkarr::dns::rdata::SVCB;
use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
use pubky::{Keypair, Pubky, PubkyHttpClient};
use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tower::ServiceExt;

struct FakeHs {
    sessions: Mutex<HashMap<String, (String, Vec<u8>)>>,
    files: Mutex<HashMap<String, Vec<u8>>>,
}

impl FakeHs {
    #[allow(deprecated)]
    fn add_user(&self, kp: &Keypair, cookie: &str, caps: &str) -> String {
        let z32 = kp.public_key().z32();
        let rec = pubky::CookieSessionRecord::new(&kp.public_key(), caps.parse().unwrap(), None).serialize();
        self.sessions
            .lock()
            .unwrap()
            .insert(format!("{z32}={cookie}"), (z32.clone(), rec));
        z32
    }
}

async fn hs_answer(State(hs): State<Arc<FakeHs>>, req: Request) -> impl IntoResponse {
    let path = req.uri().path().to_string();
    if path == "/info" {
        return axum::Json(serde_json::json!({"features": []})).into_response();
    }
    let cookie = req
        .headers()
        .get("cookie")
        .and_then(|h| h.to_str().ok())
        .map(str::to_string);
    let session_hit = cookie
        .as_deref()
        .and_then(|c| hs.sessions.lock().unwrap().get(c).cloned());

    if path == "/session" {
        return match session_hit {
            Some((_, rec)) => rec.into_response(),
            None => StatusCode::UNAUTHORIZED.into_response(),
        };
    }

    let method = req.method().clone();
    if method == Method::PUT {
        let Some((owner, _)) = session_hit else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        let bytes = req.into_body().collect().await.unwrap().to_bytes().to_vec();
        hs.files.lock().unwrap().insert(format!("{owner}:{path}"), bytes);
        return StatusCode::CREATED.into_response();
    }

    if method == Method::DELETE {
        let Some((owner, _)) = session_hit else {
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
        let owner_from_host = req
            .headers()
            .get("host")
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.split('.').next())
            .filter(|k| k.len() == 52)
            .map(str::to_string);
        let owner = session_hit
            .as_ref()
            .map(|(o, _)| o.clone())
            .or(owner_from_pubky_host)
            .or(owner_from_host);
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

struct StandInNexus {
    calls: Mutex<Vec<String>>,
    hang: bool,
    notify: tokio::sync::Notify,
}

impl StandInNexus {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    async fn wait_for(&self, n: usize) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while self.calls.lock().unwrap().len() < n {
            if tokio::time::Instant::now() >= deadline {
                panic!("timed out waiting for {n} nexus calls, got {:?}", self.calls());
            }
            tokio::select! {
                _ = self.notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(10)) => {}
            }
        }
    }
}

async fn spawn_nexus(hang: bool) -> (Arc<StandInNexus>, String) {
    let st = Arc::new(StandInNexus {
        calls: Mutex::new(Vec::new()),
        hang,
        notify: tokio::sync::Notify::new(),
    });
    let st_c = st.clone();
    let app = axum::Router::new().route(
        "/v0/ingest/{user}",
        any(move |AxumPath(user): AxumPath<String>, req: Request| {
            let st = st_c.clone();
            async move {
                if req.method() != Method::PUT {
                    return StatusCode::METHOD_NOT_ALLOWED.into_response();
                }
                if st.hang {
                    std::future::pending::<()>().await;
                }
                st.calls.lock().unwrap().push(user);
                st.notify.notify_waiters();
                StatusCode::OK.into_response()
            }
        }),
    );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (st, format!("http://127.0.0.1:{port}"))
}

struct Env {
    hs: Arc<FakeHs>,
    hs_kp: Keypair,
    cache: Arc<InMemoryCache>,
    node: Arc<NodeState>,
    sync: Arc<PubkySync>,
    homeserver: NodeHomeserver,
    owner_z32: String,
    server: axum_server::Handle<std::net::SocketAddr>,
    dir: tempfile::TempDir,
}

impl Drop for Env {
    fn drop(&mut self) {
        self.server.shutdown();
    }
}

impl Env {
    async fn new(nexus_base: &str, contact: Option<&str>, enable_notice: bool) -> Self {
        Self::with_network(Network::Mainnet, nexus_base, contact, enable_notice).await
    }

    async fn with_network(
        network: Network,
        nexus_base: &str,
        contact: Option<&str>,
        enable_notice: bool,
    ) -> Self {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let owner_kp = Keypair::random();
        let hs_kp = Keypair::random();
        let hs = Arc::new(FakeHs {
            sessions: Mutex::new(HashMap::new()),
            files: Mutex::new(HashMap::new()),
        });
        let owner_z32 = hs.add_user(&owner_kp, "owner-cookie", LOGIN_CAPABILITIES);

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
        let app = axum::Router::new().fallback(hs_answer).with_state(hs.clone());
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
        let session = pubky
            .restore_session(&format!("{owner_z32}:owner-cookie"))
            .await
            .unwrap();

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        let cfg = PmPubkyConfig {
            nexus_base: nexus_base.to_string(),
            user_agent_contact: contact.unwrap_or("unknown").to_string(),
            network,
            ..Default::default()
        };
        let node = NodeState::new(
            NodeSettings {
                name: "nexus-notice-test".into(),
                version: "0".into(),
                db_path: db.clone(),
                scan_folders: vec![],
                art_dir: dir.path().join("art"),
                mirror_dir: dir.path().join("mirror"),
                pipeline: Default::default(),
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
        let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), network);
        node.set_homeserver(homeserver.clone());
        if enable_notice {
            node.enable_nexus_notice();
        }
        let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
        Self {
            hs,
            hs_kp,
            cache,
            node,
            sync,
            homeserver,
            owner_z32,
            server,
            dir,
        }
    }

    fn sign_in(&self) {
        self.node.set_sync(Some(self.sync.clone()));
    }

    fn add_listener(&self, cookie: &str) -> (String, String) {
        let kp = Keypair::random();
        let z32 = self
            .hs
            .add_user(&kp, cookie, pm_api::personal::PERSONAL_CAPABILITIES);
        let pkt = SignedPacket::builder()
            .https(
                "_pubky".try_into().unwrap(),
                SVCB::new(0, self.hs_kp.public_key().z32().as_str().try_into().unwrap()),
                3600,
            )
            .sign(&kp)
            .unwrap();
        self.cache.put(&pkt.public_key().into(), &pkt);

        let grants_dir = self.dir.path().join("grants");
        std::fs::create_dir_all(&grants_dir).unwrap();
        pm_api::imports::write_private(
            &grants_dir.join(format!("{z32}.session")),
            format!("{z32}:{cookie}").as_bytes(),
        )
        .unwrap();

        self.node
            .library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [
                    {"key": z32, "access": "music", "music_enabled": true, "added_at": 1}
                ]})
                .to_string(),
            )
            .unwrap();
        let token = pm_api::accounts::mint(&self.node, &z32).unwrap();
        (z32, token)
    }
}

async fn call_as(
    app: &axum::Router,
    token: &str,
    method: &str,
    uri: &str,
    body: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    let req = axum::http::Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {token}"))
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
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null)
    };
    (status, json)
}

#[tokio::test]
async fn sign_in_alone_and_private_writes_never_notify_nexus_until_shared_or_followed() {
    let (nexus, nexus_url) = spawn_nexus(false).await;
    let env = Env::new(&nexus_url, Some("ops@example.org"), true).await;
    env.sign_in();
    let _ = env.sync.sync(&env.node.library).await.unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(nexus.calls().is_empty(), "sign-in + empty sync must not notify");

    let app = router(env.node.clone());
    // Private collection: sync writes only to /priv/social/v1/posts/ -> no Nexus call.
    let (st, created) = call_as(
        &app,
        "owner-secret",
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({"name": "Private Mix"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cid = created["summary"]["id"].as_str().unwrap().to_string();
    let _ = env.sync.sync(&env.node.library).await.unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(nexus.calls().is_empty(), "private collection must not notify");

    // Sharing it writes to /pub/social/v1/posts/ -> one Nexus call with owner's key.
    let (st, _) = call_as(
        &app,
        "owner-secret",
        "PUT",
        &format!("/v1/playlists/{cid}/visibility"),
        Some(serde_json::json!({"public": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let _ = env.sync.sync(&env.node.library).await.unwrap();
    nexus.wait_for(1).await;
    assert_eq!(nexus.calls(), vec![env.owner_z32.clone()]);
}

#[tokio::test]
async fn owner_follow_notifies_once_and_unfollow_never_notifies() {
    let other = Keypair::random().public_key().z32();

    // Unfollow alone with a fresh notice never notifies.
    let (nexus_unfollow, url_unfollow) = spawn_nexus(false).await;
    let env_u = Env::new(&url_unfollow, Some("ops@example.org"), true).await;
    env_u.sign_in();
    let app_u = router(env_u.node.clone());
    let (st, _) = call_as(
        &app_u,
        "owner-secret",
        "DELETE",
        &format!("/v1/profiles/{other}/follow"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(nexus_unfollow.calls().is_empty(), "unfollow must not notify");

    // Follow triggers one call with owner's key; subsequent unfollow triggers none.
    let (nexus, url) = spawn_nexus(false).await;
    let env = Env::new(&url, Some("ops@example.org"), true).await;
    env.sign_in();
    let app = router(env.node.clone());
    let (st, _) = call_as(
        &app,
        "owner-secret",
        "PUT",
        &format!("/v1/profiles/{other}/follow"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    nexus.wait_for(1).await;
    assert_eq!(nexus.calls(), vec![env.owner_z32.clone()]);

    let (st, _) = call_as(
        &app,
        "owner-secret",
        "DELETE",
        &format!("/v1/profiles/{other}/follow"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(nexus.calls().len(), 1);
}

#[tokio::test]
async fn hanging_nexus_never_blocks_follow() {
    let other = Keypair::random().public_key().z32();
    let (_nexus, hang_url) = spawn_nexus(true).await;
    let env = Env::new(&hang_url, Some("ops@example.org"), true).await;
    env.sign_in();
    let app = router(env.node.clone());

    let started = std::time::Instant::now();
    let (st, _) = call_as(
        &app,
        "owner-secret",
        "PUT",
        &format!("/v1/profiles/{other}/follow"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn listener_public_tag_notifies_with_listeners_key_not_owners() {
    let (nexus, nexus_url) = spawn_nexus(false).await;
    let env = Env::new(&nexus_url, Some("ops@example.org"), true).await;
    env.sign_in();
    let (listener_z32, listener_tok) = env.add_listener("listener-cookie");
    let app = router(env.node.clone());

    let (st, _) = call_as(
        &app,
        &listener_tok,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({
            "uri": "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69",
            "label": "ambient"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    nexus.wait_for(1).await;
    assert_eq!(nexus.calls(), vec![listener_z32]);
    assert!(!nexus.calls().contains(&env.owner_z32));
}

#[tokio::test]
async fn move_tags_to_v1_writes_without_notifying_nexus() {
    let (nexus, nexus_url) = spawn_nexus(false).await;
    let env = Env::new(&nexus_url, Some("ops@example.org"), true).await;
    env.sign_in();
    let old_id = pm_pubky::ids::timestamp_id(1_792_555_000_000_000);
    let old_path = format!("{}{old_id}", pm_pubky::schemas::TAG_DIR);
    let old_tag = serde_json::to_vec(&serde_json::json!({
        "uri": "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69",
        "label": "dub",
        "created_at": 1_792_555_000_000_000_i64
    }))
    .unwrap();
    env.hs
        .files
        .lock()
        .unwrap()
        .insert(format!("{}:{old_path}", env.owner_z32), old_tag);

    let (moved, kept) = env
        .homeserver
        .move_tags_to_v1(env.sync.session(), pm_pubky::schemas::TAG_DIR, &|| true)
        .await
        .unwrap();
    assert_eq!((moved, kept), (1, 0));
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        nexus.calls().is_empty(),
        "move_tags_to_v1 must never trigger Nexus ingest"
    );
}

#[tokio::test]
async fn off_by_default_testnet_default_and_contact_without_restart() {
    let other = Keypair::random().public_key().z32();

    // 1. No notice given (enable_nexus_notice not called): follow makes 0 calls.
    let (nexus_off, url_off) = spawn_nexus(false).await;
    let env_off = Env::new(&url_off, Some("ops@example.org"), false).await;
    env_off.sign_in();
    let app_off = router(env_off.node.clone());
    let (st, _) = call_as(
        &app_off,
        "owner-secret",
        "PUT",
        &format!("/v1/profiles/{other}/follow"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(nexus_off.calls().is_empty());

    // 2. Testnet with default nexus_base: no notice even when enabled + contact set.
    let env_testnet = Env::with_network(
        Network::Testnet,
        pm_pubky::config::DEFAULT_NEXUS_BASE,
        Some("ops@example.org"),
        true,
    )
    .await;
    assert!(env_testnet.homeserver.nexus_notice().is_none());

    // 3. Node without upstream contact makes no Nexus calls, then works once contact is set.
    let (nexus, url) = spawn_nexus(false).await;
    let env = Env::new(&url, None, true).await;
    assert!(env.node.discovery().is_none());
    assert!(env.homeserver.nexus_notice().is_none());
    env.homeserver
        .write_object(
            env.sync.session(),
            &format!("/pub/social/v1/follows/{other}.json"),
            &serde_json::json!({}),
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        nexus.calls().is_empty(),
        "without upstream contact, no Nexus call is made"
    );

    // Setting contact enables the notice on the existing NodeHomeserver without a restart.
    env.node.set_contact("ops@example.org").unwrap();
    assert!(env.homeserver.nexus_notice().is_some());
    env.sign_in();
    let app = router(env.node.clone());
    let (st, _) = call_as(
        &app,
        "owner-secret",
        "PUT",
        &format!("/v1/profiles/{other}/follow"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    nexus.wait_for(1).await;
    assert_eq!(nexus.calls(), vec![env.owner_z32.clone()]);
}
