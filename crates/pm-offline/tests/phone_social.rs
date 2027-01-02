//! End-to-end integration tests for Phase 5 phone-mode social routes and two-device
//! homeserver sync (`a1..a16`, `b1..b8`, `c2..c6`).

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::IntoResponse;
use pm_offline::phone::{account::Account, data, Config, Phone};
use pm_pubky::homeserver::NodeHomeserver;
use pubky::pkarr::dns::rdata::SVCB;
use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
use pubky::{CookieSessionRecord, Keypair, Pubky, PubkyHttpClient};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

async fn call(
    http: &reqwest::Client,
    base: &str,
    key: &str,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut req = http.request(method, format!("{base}{path}")).bearer_auth(key);
    if let Some(v) = body {
        req = req.json(&v);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

type CapList = Vec<(String, bool, bool)>;
type HoldGate = (String, Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>);

#[derive(Default)]
struct HsStore {
    files: Mutex<BTreeMap<String, Vec<u8>>>,
    sessions: Mutex<HashMap<String, Vec<u8>>>,
    session_caps: Mutex<HashMap<String, CapList>>,
    fail_priv_put_507: AtomicBool,
    fail_put_507_sub: Mutex<Option<String>>,
    fail_put_err_sub: Mutex<Option<(String, StatusCode)>>,
    fail_get_err_sub: Mutex<Option<(String, StatusCode)>>,
    empty_listings: AtomicBool,
    hold_put: Mutex<Option<HoldGate>>,
    hold_get: Mutex<Option<HoldGate>>,
    get_paths: Mutex<Vec<String>>,
    put_paths: Mutex<Vec<String>>,
    delete_paths: Mutex<Vec<String>>,
}

fn parse_caps(caps_str: &str) -> Vec<(String, bool, bool)> {
    caps_str
        .split(',')
        .filter_map(|part| {
            let (prefix, perms) = part.trim().rsplit_once(':')?;
            Some((prefix.to_string(), perms.contains('r'), perms.contains('w')))
        })
        .collect()
}

fn cookie_from_req(req: &Request) -> Option<String> {
    let hdr = req.headers().get("cookie")?.to_str().ok()?;
    let (_, val) = hdr.split_once('=')?;
    Some(val.trim().to_string())
}

fn cap_allows(caps: &[(String, bool, bool)], path: &str, write: bool) -> bool {
    caps.iter()
        .any(|(prefix, r, w)| path.starts_with(prefix) && if write { *w } else { *r })
}

struct MockHomeserver {
    owner: Keypair,
    port: u16,
    pem: String,
    cache: Arc<InMemoryCache>,
    store: Arc<HsStore>,
    handle: axum_server::Handle<std::net::SocketAddr>,
}

impl Drop for MockHomeserver {
    fn drop(&mut self) {
        self.handle.shutdown();
    }
}

impl MockHomeserver {
    async fn start() -> Self {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let owner = Keypair::random();
        let hs_key = Keypair::random();
        let hs_z32 = hs_key.public_key().z32();
        let owner_z32 = owner.public_key().z32();

        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let pem = cert.cert.pem();
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem(
            pem.clone().into_bytes(),
            cert.signing_key.serialize_pem().into_bytes(),
        )
        .await
        .unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = axum_server::Handle::new();
        let serving = handle.clone();
        let store = Arc::new(HsStore::default());

        let app = {
            let store = store.clone();
            let owner_id = owner_z32.clone();
            axum::Router::new()
                .fallback(move |State(st): State<Arc<HsStore>>, req: Request| {
                    let owner_id = owner_id.clone();
                    async move {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let query = req.uri().query().unwrap_or("").to_string();
                        if path == "/info" {
                            return axum::Json(json!({ "features": [] })).into_response();
                        }
                        if path == "/session" {
                            if let Some(cookie_hdr) =
                                req.headers().get("cookie").and_then(|h| h.to_str().ok())
                            {
                                if let Some((_, val)) = cookie_hdr.split_once('=') {
                                    if let Some(rec) = st.sessions.lock().unwrap().get(val.trim()).cloned() {
                                        return (StatusCode::OK, rec).into_response();
                                    }
                                }
                            }
                            return StatusCode::UNAUTHORIZED.into_response();
                        }
                        let cookie = cookie_from_req(&req);
                        let is_write = method == Method::PUT || method == Method::DELETE;
                        if path.starts_with("/priv/") {
                            let has_session = cookie
                                .as_deref()
                                .is_some_and(|c| st.sessions.lock().unwrap().contains_key(c));
                            if !has_session {
                                return StatusCode::UNAUTHORIZED.into_response();
                            }
                        }
                        if is_write || path.starts_with("/priv/") {
                            if let Some(c) = cookie.as_deref() {
                                if let Some(caps) = st.session_caps.lock().unwrap().get(c).cloned() {
                                    if !cap_allows(&caps, &path, is_write) {
                                        return (StatusCode::FORBIDDEN, "capability missing").into_response();
                                    }
                                }
                            }
                        }
                        if method == Method::GET && path.ends_with('/') {
                            if st.empty_listings.load(Ordering::SeqCst) {
                                return (StatusCode::NOT_FOUND, "").into_response();
                            }
                            let shallow = query.split('&').any(|p| p == "shallow=true");
                            let files = st.files.lock().unwrap();
                            let mut lines = Vec::new();
                            let mut dirs = std::collections::BTreeSet::new();
                            for k in files.keys() {
                                if let Some(rest) = k.strip_prefix(&path) {
                                    if shallow {
                                        if let Some(sub) = rest.split_once('/') {
                                            dirs.insert(format!("{path}{}/", sub.0));
                                        } else {
                                            lines.push(format!("pubky://{owner_id}{k}"));
                                        }
                                    } else {
                                        lines.push(format!("pubky://{owner_id}{k}"));
                                    }
                                }
                            }
                            for d in dirs {
                                lines.push(format!("pubky://{owner_id}{d}"));
                            }
                            if lines.is_empty() {
                                return (StatusCode::NOT_FOUND, "").into_response();
                            }
                            let body = format!("{}\n", lines.join("\n"));
                            return (StatusCode::OK, [("content-type", "text/plain")], body).into_response();
                        }
                        match method {
                            Method::HEAD => {
                                let files = st.files.lock().unwrap();
                                match files.get(&path) {
                                    Some(b) => (StatusCode::OK, [("content-length", b.len().to_string())])
                                        .into_response(),
                                    None => StatusCode::NOT_FOUND.into_response(),
                                }
                            }
                            Method::GET => {
                                st.get_paths.lock().unwrap().push(path.clone());
                                let held = {
                                    let mut g = st.hold_get.lock().unwrap();
                                    if g.as_ref().is_some_and(|(sub, _, _)| path.contains(sub)) {
                                        g.take()
                                    } else {
                                        None
                                    }
                                };
                                if let Some((_, entered, release)) = held {
                                    entered.notify_one();
                                    let _ = tokio::time::timeout(
                                        std::time::Duration::from_secs(20),
                                        release.notified(),
                                    )
                                    .await;
                                }
                                if let Some((sub, code)) = st.fail_get_err_sub.lock().unwrap().clone() {
                                    if path.contains(&sub) {
                                        return (code, "simulated error").into_response();
                                    }
                                }
                                let files = st.files.lock().unwrap();
                                match files.get(&path) {
                                    Some(b) => (StatusCode::OK, b.clone()).into_response(),
                                    None => StatusCode::NOT_FOUND.into_response(),
                                }
                            }
                            Method::PUT => {
                                st.put_paths.lock().unwrap().push(path.clone());
                                if path.starts_with("/priv/") && st.fail_priv_put_507.load(Ordering::SeqCst) {
                                    return (StatusCode::INSUFFICIENT_STORAGE, "full").into_response();
                                }
                                if let Some(sub) = st.fail_put_507_sub.lock().unwrap().clone() {
                                    if path.contains(&sub) {
                                        return (StatusCode::INSUFFICIENT_STORAGE, "full").into_response();
                                    }
                                }
                                if let Some((sub, code)) = st.fail_put_err_sub.lock().unwrap().clone() {
                                    if path.contains(&sub) {
                                        return (code, "simulated error").into_response();
                                    }
                                }
                                let held = {
                                    let mut g = st.hold_put.lock().unwrap();
                                    if g.as_ref().is_some_and(|(sub, _, _)| path.contains(sub)) {
                                        g.take()
                                    } else {
                                        None
                                    }
                                };
                                if let Some((_, entered, release)) = held {
                                    entered.notify_one();
                                    let _ = tokio::time::timeout(
                                        std::time::Duration::from_secs(20),
                                        release.notified(),
                                    )
                                    .await;
                                }
                                let body: Bytes = axum::body::to_bytes(req.into_body(), 4 * 1024 * 1024)
                                    .await
                                    .unwrap_or_default();
                                st.files.lock().unwrap().insert(path, body.to_vec());
                                StatusCode::NO_CONTENT.into_response()
                            }
                            Method::DELETE => {
                                st.delete_paths.lock().unwrap().push(path.clone());
                                let existed = st.files.lock().unwrap().remove(&path).is_some();
                                if existed {
                                    StatusCode::NO_CONTENT.into_response()
                                } else {
                                    StatusCode::NOT_FOUND.into_response()
                                }
                            }
                            other => {
                                eprintln!("MockHomeserver 405: {other} {path}");
                                (StatusCode::METHOD_NOT_ALLOWED, format!("{other} {path}")).into_response()
                            }
                        }
                    }
                })
                .with_state(store.clone())
        };

        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .handle(serving)
                .serve(app.into_make_service())
                .await
                .unwrap();
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), handle.listening())
            .await
            .unwrap()
            .unwrap();

        let cache = Arc::new(InMemoryCache::new(NonZeroUsize::new(4).unwrap()));
        let mut target = SVCB::new(1, "localhost".try_into().unwrap());
        target.set_port(port);
        let hs_packet = SignedPacket::builder()
            .https(".".try_into().unwrap(), target, 3600)
            .sign(&hs_key)
            .unwrap();
        let user_packet = SignedPacket::builder()
            .https(
                "_pubky".try_into().unwrap(),
                SVCB::new(0, hs_z32.as_str().try_into().unwrap()),
                3600,
            )
            .sign(&owner)
            .unwrap();
        cache.put(&hs_packet.public_key().into(), &hs_packet);
        cache.put(&user_packet.public_key().into(), &user_packet);

        Self {
            owner,
            port,
            pem,
            cache,
            store,
            handle,
        }
    }

    fn owner_z32(&self) -> String {
        self.owner.public_key().z32()
    }

    async fn account_with_caps(&self, cookie: &str, caps_str: &str) -> Account {
        let rec =
            CookieSessionRecord::new(&self.owner.public_key(), caps_str.parse().unwrap(), None).serialize();
        self.store
            .sessions
            .lock()
            .unwrap()
            .insert(cookie.to_string(), rec);
        self.store
            .session_caps
            .lock()
            .unwrap()
            .insert(cookie.to_string(), parse_caps(caps_str));

        let mut builder = PubkyHttpClient::builder();
        let cache = self.cache.clone();
        builder.pkarr(|b| {
            b.no_default_network()
                .bootstrap(&["127.0.0.1:1"])
                .cache(cache as Arc<dyn Cache>)
        });
        builder.add_root_certificates_pem(self.pem.as_bytes()).unwrap();
        let pubky = Pubky::with_client(builder.build().unwrap());
        let session = pubky
            .restore_session(&format!("{}:{cookie}", self.owner_z32()))
            .await
            .unwrap();
        let hs = NodeHomeserver::from_pubky_on(pubky, pm_pubky::Network::Mainnet);
        Account::of(hs, session)
    }

    async fn full_account(&self) -> Account {
        let _ = self.port;
        self.account_with_caps("full-cookie", pm_pubky::homeserver::PHONE_CAPABILITIES)
            .await
    }
}

/// The searches the stand-in's Pinakes was asked.
static SEARCHES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

async fn ensure_nexus_standin() {
    static INIT: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
    INIT.get_or_init(|| async {
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        std_listener.set_nonblocking(true).unwrap();
        let addr = std_listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let app = axum::Router::new()
                    .route(
                        "/v0/resource/by-uri",
                        axum::routing::get(
                            |axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>| async move {
                                let uri = q.get("uri").cloned().unwrap_or_default();
                                if uri.contains("999991") {
                                    return (
                                        StatusCode::NOT_FOUND,
                                        axum::Json(json!({ "error": "not found" })),
                                    )
                                        .into_response();
                                }
                                if uri.contains("999992") {
                                    return (
                                        StatusCode::BAD_GATEWAY,
                                        axum::Json(json!({ "error": "upstream" })),
                                    )
                                        .into_response();
                                }
                                axum::Json(json!({
                                    "resource": {
                                        "id": "00112233445566778899aabbccddeeff",
                                        "uri": uri,
                                    },
                                    "tags": [{
                                        "label": "dub",
                                        "taggers": ["pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy"],
                                        "taggers_count": 1
                                    }]
                                }))
                                .into_response()
                            },
                        ),
                    )
                    .route(
                        "/v0/stream/users/by_ids",
                        axum::routing::post(|| async { axum::Json(json!([])) }),
                    )
                    .route(
                        "/v1/search",
                        axum::routing::get(|uri: axum::http::Uri| async move {
                            let q = uri.query().unwrap_or_default().to_string();
                            SEARCHES.lock().unwrap().push(q);
                            axum::Json(json!({ "items": [] }))
                        }),
                    )
                    .fallback(|| async { StatusCode::NOT_FOUND });
                let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
                axum::serve(listener, app).await.unwrap();
            });
        });
        pm_offline::phone::data::set_discovery_urls_for_test(&base, &base);
    })
    .await;
}

fn open_phone(dir: &std::path::Path, pubky: &str) -> Arc<Phone> {
    Phone::open(Config {
        dir: dir.to_path_buf(),
        cache: dir.join("streams"),
        version: "test".into(),
        pubky: Some(pubky.into()),
        tidal: Default::default(),
    })
    .unwrap()
}

#[tokio::test]
async fn phone_mode_supports_tags_collections_smart_and_follow() {
    ensure_nexus_standin().await;
    let dir = tempfile::tempdir().unwrap();
    let phone = open_phone(dir.path(), "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy");
    let key = phone.key().to_string();
    let (addr, task) = pm_offline::phone::serve(phone).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // 1. Capabilities + minimal Pubky permission audit
    let (st, info) = call(&http, &base, &key, Method::GET, "/v1/info", None).await;
    assert_eq!(st, 200);
    let caps = info["capabilities"].as_array().unwrap();
    assert!(caps.contains(&json!("tags")));
    assert!(caps.contains(&json!("collections")));
    assert!(pm_pubky::homeserver::PHONE_CAPABILITIES.contains("/pub/pubky.app/follows/:rw"));
    assert!(!pm_pubky::homeserver::PHONE_CAPABILITIES
        .split(',')
        .any(|c| c == "/pub/pubky.app/:rw" || c == "/priv/pubky.music/:rw"));

    // 2. Tags: add, list, bulk, rename, merge
    let mb = "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    let tidal = "https://tidal.com/browse/track/12345";
    let (st, res) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": mb, "label": "#Dub" })),
    )
    .await;
    assert_eq!(st, 200, "{res}");
    assert_eq!(res["tags"][0]["label"], "dub");

    let (st, bulk) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/bulk",
        Some(json!({ "uris": [mb, tidal], "label": "ambient" })),
    )
    .await;
    assert_eq!(st, 200, "{bulk}");
    assert_eq!(bulk["tagged"], 2);

    let (st, ren) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/rename",
        Some(json!({ "from": "dub", "to": "dub-techno" })),
    )
    .await;
    assert_eq!(st, 200, "{ren}");
    assert!(ren["updated"].as_u64().unwrap() >= 1);

    let (st, merge) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/merge",
        Some(json!({ "sources": ["dub-techno"], "to": "ambient" })),
    )
    .await;
    assert_eq!(st, 200, "{merge}");
    assert_eq!(merge["to"], "ambient");
    assert_eq!(merge["updated"], 1);
    assert_eq!(merge["added"], 0);
    assert_eq!(merge["removed"], 1);

    let (st, all_tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    assert_eq!(st, 200);
    let rows = all_tags["tags"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .all(|r| r["label"] == "ambient" && r["uri"].is_string()));

    let (st, search_t) = call(
        &http,
        &base,
        &key,
        Method::GET,
        "/v1/search/tags?prefix=amb",
        None,
    )
    .await;
    assert_eq!(st, 200, "{search_t}");
    assert_eq!(search_t["mine"][0]["label"], "ambient");
    assert_eq!(search_t["mine"][0]["count"], 2);
    assert!(search_t["others"].is_array());

    // /v1/discover/uri against a local stand-in (200, "not found", and 502)
    ensure_nexus_standin().await;
    let (st, disc_u) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/discover/uri?uri={}", mb),
        None,
    )
    .await;
    assert_eq!(st, 200, "{disc_u}");
    assert_eq!(disc_u["indexed"], true, "{disc_u}");
    assert_eq!(disc_u["tags"][0][0], "dub", "{disc_u}");

    let (st_nf, disc_nf) = call(
        &http,
        &base,
        &key,
        Method::GET,
        "/v1/discover/uri?uri=https://tidal.com/browse/track/999991",
        None,
    )
    .await;
    assert_eq!(st_nf, 200, "{disc_nf}");
    assert_eq!(disc_nf["indexed"], false, "{disc_nf}");

    let (st_502, disc_502) = call(
        &http,
        &base,
        &key,
        Method::GET,
        "/v1/discover/uri?uri=https://tidal.com/browse/track/999992",
        None,
    )
    .await;
    assert_eq!(st_502, 502, "{disc_502}");

    let (st, tag_home) = call(&http, &base, &key, Method::GET, "/v1/home/tag?labels=", None).await;
    assert_eq!(st, 200, "{tag_home}");
    assert_eq!(tag_home["section"], "tag");
    assert_eq!(tag_home["tags"], json!([]));

    let (st, bad_del) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        "/v1/tags?uri=tidal:track:1",
        None,
    )
    .await;
    assert_eq!(st, 400, "{bad_del}");

    // 3. Collections: create, reorder preserves added_at (`a5`), from-queue resolves tidal:track (`a10`) & 422 empty
    let (st, bad_col) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Bad Image", "image": "javascript:alert(1)" })),
    )
    .await;
    assert_eq!(st, 400, "{bad_col}");
    let (st, created) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Late Night", "uris": [mb, tidal] })),
    )
    .await;
    assert_eq!(st, 200, "{created}");
    let cid = created["summary"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["summary"]["visibility"], "private");
    assert_eq!(created["summary"]["items"], 2);
    let orig_added = created["playlist"]["items"][0]["added_at"].as_i64().unwrap();

    // Reorder keeps original added_at (`a5`)
    let (st, reord) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}"),
        Some(json!({ "uris": ["https://tidal.com/track/12345", mb] })),
    )
    .await;
    assert_eq!(st, 200, "{reord}");
    assert_eq!(reord["playlist"]["items"][1]["added_at"], orig_added);

    let (st, vis) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    assert_eq!(st, 200, "{vis}");
    assert_eq!(vis["summary"]["visibility"], "public");

    let (st, pf) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{cid}/play-from"),
        None,
    )
    .await;
    assert_eq!(st, 200, "{pf}");
    assert_eq!(pf["items"].as_array().unwrap().len(), 2);

    // from-queue resolves tidal:track:99 (`a10`), rejects non-music links (`a16`), and 422s when empty
    let (st, fq_empty) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists/from-queue",
        Some(json!({ "name": "Empty", "uris": ["not-a-valid-uri", "https://example.com/blog"] })),
    )
    .await;
    assert_eq!(st, 422, "{fq_empty}");

    let (st, fq) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists/from-queue",
        Some(json!({ "name": "From queue", "uris": ["tidal:track:99", "not-a-valid-uri"] })),
    )
    .await;
    assert_eq!(st, 200, "{fq}");
    assert_eq!(fq["skipped"], json!(["not-a-valid-uri"]));
    assert_eq!(
        fq["playlist"]["playlist"]["items"][0]["uri"],
        "https://tidal.com/track/99"
    );

    // Bookmarks split pubky://.../posts/... into `posts` (`c6`)
    let post_link =
        "pubky://pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy/pub/social/v1/posts/0035WKVKQDHSM";
    let (st, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": post_link })),
    )
    .await;
    assert_eq!(st, 200);
    let (st, bm) = call(&http, &base, &key, Method::GET, "/v1/favourites", None).await;
    assert_eq!(st, 200);
    assert!(bm["posts"].as_array().unwrap().contains(&json!(post_link)));

    // 4. Smart collections: both ambient songs (TIDAL + MusicBrainz) match (`b5`, `c5`),
    //    `reach: all` excludes untagged items (`c2`), `genre` rule leaves non-local `unchecked` (`c4`)
    let (st, smart_created) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "#ambient mix", "reach": "all", "tags": ["ambient"], "match": "any" })),
    )
    .await;
    assert_eq!(st, 201, "{smart_created}");
    let sid = smart_created["id"].as_str().unwrap().to_string();

    let (st, sm_tracks) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/smart/{sid}/tracks"),
        None,
    )
    .await;
    assert_eq!(st, 200, "{sm_tracks}");
    assert_eq!(sm_tracks["matched"], 2);

    let (st, sm_genre) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart/preview",
        Some(json!({ "rules": [{ "field": "genre", "op": "contains", "value": "techno" }], "reach": "me" })),
    )
    .await;
    assert_eq!(st, 200, "{sm_genre}");
    assert_eq!(sm_genre["matched"], 0);
    assert_eq!(sm_genre["unchecked"], 2);

    // 5. Follow queues timestamped follow entry (`a11`, `b8`)
    let ben = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    let (st, fol) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/profiles/{ben}/follow"),
        None,
    )
    .await;
    assert_eq!(st, 200, "{fol}");
    assert_eq!(fol["following"], true);

    let (st, unfol) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/profiles/{ben}/follow"),
        None,
    )
    .await;
    assert_eq!(st, 200, "{unfol}");
    assert_eq!(unfol["following"], false);

    task.abort();
}

#[tokio::test]
async fn two_phones_sync_against_stand_in_homeserver_and_protect_data() {
    let hs = MockHomeserver::start().await;
    let owner = hs.owner_z32();
    let d1 = tempfile::tempdir().unwrap();
    let d2 = tempfile::tempdir().unwrap();
    let p1 = open_phone(d1.path(), &owner);
    let p2 = open_phone(d2.path(), &owner);
    let acct1 = hs.full_account().await;
    let acct2 = hs.full_account().await;

    let (a1, t1) = pm_offline::phone::serve(p1.clone()).await.unwrap();
    let (a2, t2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
    let b1 = format!("http://{a1}");
    let b2 = format!("http://{a2}");
    let k1 = p1.key().to_string();
    let k2 = p2.key().to_string();
    let http = reqwest::Client::new();

    // Unknown future smart_collections entry on remote prefs (`b1`) is preserved on both phones
    hs.store.files.lock().unwrap().insert(
        pm_pubky::homeserver::PREFS_PATH.into(),
        serde_json::to_vec(&json!({
            "version": 1,
            "updated_at": 10,
            "smart_collections": {
                "future_unknown_entry": { "future": true, "schema": 99 }
            }
        }))
        .unwrap(),
    );

    // Offline smart creations on both phones (`a1`): neither overwrites the other
    let (st, s1) = call(
        &http,
        &b1,
        &k1,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Phone 1 Mix", "reach": "me", "tags": ["dub"], "match": "any" })),
    )
    .await;
    assert_eq!(st, 201);
    let s1_id = s1["id"].as_str().unwrap().to_string();

    let (st, s2) = call(
        &http,
        &b2,
        &k2,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Phone 2 Mix", "reach": "me", "tags": ["house"], "match": "any" })),
    )
    .await;
    assert_eq!(st, 201);
    let s2_id = s2["id"].as_str().unwrap().to_string();

    let r1 = data::sync(&p1, &acct1).await;
    assert!(r1.error.is_none(), "p1 sync1 failed: {r1:?}");
    let r2 = data::sync(&p2, &acct2).await;
    assert!(r2.error.is_none(), "p2 sync1 failed: {r2:?}");
    let r3 = data::sync(&p1, &acct1).await;
    assert!(r3.error.is_none(), "p1 sync2 failed: {r3:?}");

    let prefs_raw: Value = serde_json::from_slice(
        hs.store
            .files
            .lock()
            .unwrap()
            .get(pm_pubky::homeserver::PREFS_PATH)
            .unwrap(),
    )
    .unwrap();
    assert!(prefs_raw["smart_collections"][&s1_id].is_object(), "s1 kept");
    assert!(prefs_raw["smart_collections"][&s2_id].is_object(), "s2 kept");
    assert_eq!(
        prefs_raw["smart_collections"]["future_unknown_entry"]["future"], true,
        "unknown prefs entry preserved (b1)"
    );

    // Collections: create on Phone 1 (public), sync to Phone 2, edit concurrently (`a3`),
    // then Make private on Phone 2 + pure content edit on Phone 1 (`a2`) + full storage Make private (`a7`)!
    let t_a = "https://tidal.com/track/1001";
    let t_b = "https://tidal.com/track/1002";
    let t_c = "https://tidal.com/track/1003";
    let (st, col) = call(
        &http,
        &b1,
        &k1,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Shared Crate", "uris": [t_a] })),
    )
    .await;
    assert_eq!(st, 200);
    let cid = col["summary"]["id"].as_str().unwrap().to_string();
    let _ = call(
        &http,
        &b1,
        &k1,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    // Sync Phone 1 -> verify files written under both /priv/ and /pub/
    let _ = data::sync(&p1, &acct1).await;
    {
        let files = hs.store.files.lock().unwrap();
        assert!(files
            .keys()
            .any(|k| k.starts_with(&format!("/priv/social/v1/posts/{cid}/"))));
        assert!(files
            .keys()
            .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))));
    }
    let _ = data::sync(&p2, &acct2).await;

    // Concurrent edits offline on Phone 1 (+t_b) and Phone 2 (+t_c) (`a3`)
    let _ = call(
        &http,
        &b1,
        &k1,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": [t_b] })),
    )
    .await;
    let _ = call(
        &http,
        &b2,
        &k2,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": [t_c] })),
    )
    .await;
    let r1 = data::sync(&p1, &acct1).await;
    assert!(r1.error.is_none(), "p1 sync1 failed: {r1:?}");
    let r2 = data::sync(&p2, &acct2).await;
    assert!(r2.error.is_none(), "p2 sync1 failed: {r2:?}");
    let r3 = data::sync(&p1, &acct1).await;
    assert!(r3.error.is_none(), "p1 sync2 failed: {r3:?}");
    let (_, merged1) = call(
        &http,
        &b1,
        &k1,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    let uris1: Vec<&str> = merged1["playlist"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["uri"].as_str().unwrap())
        .collect();
    assert!(
        uris1.contains(&t_a) && uris1.contains(&t_b) && uris1.contains(&t_c),
        "3-way merge preserved concurrent additions: {uris1:?}"
    );

    // Visibility independence (`a2`): Phone 2 makes private, Phone 1 makes content edit while offline
    let _ = call(
        &http,
        &b2,
        &k2,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": false })),
    )
    .await;
    let _ = data::sync(&p2, &acct2).await;
    let _ = call(
        &http,
        &b1,
        &k1,
        Method::PUT,
        &format!("/v1/playlists/{cid}"),
        Some(json!({ "name": "Renamed Only" })),
    )
    .await;
    let _ = data::sync(&p1, &acct1).await;
    assert!(
        !hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "content edit on Phone 1 must NOT republish collection made private on Phone 2 (a2)"
    );

    // Full storage (`507`) on /priv/ does NOT prevent Make private (`a7`)!
    let _ = call(
        &http,
        &b1,
        &k1,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    let _ = data::sync(&p1, &acct1).await;
    assert!(hs
        .store
        .files
        .lock()
        .unwrap()
        .keys()
        .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))));
    hs.store.fail_priv_put_507.store(true, Ordering::SeqCst);
    // Queue an edit (fails with 507) AND a Make private behind it!
    let _ = call(
        &http,
        &b1,
        &k1,
        Method::PUT,
        &format!("/v1/playlists/{cid}"),
        Some(json!({ "name": "Fails 507" })),
    )
    .await;
    let _ = call(
        &http,
        &b1,
        &k1,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": false })),
    )
    .await;
    let rep_507 = data::write_pending(&p1, &acct1).await;
    assert!(rep_507.error.is_some());
    assert!(
        !hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "Make private deleted /pub/ copy even while /priv/ PUT returned 507 (a7)"
    );
    hs.store.fail_priv_put_507.store(false, Ordering::SeqCst);

    // Empty listing protection (`a8`): add a second synced collection, then simulate empty remote listing
    let (_, c2) = call(
        &http,
        &b1,
        &k1,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Second Synced" })),
    )
    .await;
    let cid2 = c2["summary"]["id"].as_str().unwrap().to_string();
    let _ = data::sync(&p1, &acct1).await;
    hs.store.empty_listings.store(true, Ordering::SeqCst);
    let _ = data::sync(&p1, &acct1).await;
    let (_, cols_after_empty) = call(&http, &b1, &k1, Method::GET, "/v1/playlists", None).await;
    let col_ids: Vec<&str> = cols_after_empty
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    assert!(
        col_ids.contains(&cid.as_str()) && col_ids.contains(&cid2.as_str()),
        "empty remote listing kept local synced collections (a8): {col_ids:?}"
    );
    hs.store.empty_listings.store(false, Ordering::SeqCst);

    // Legacy `/pub/pubky.app/tags/` tag is marked read-only (`a6`) and cannot be deleted locally
    let legacy_tag = json!({
        "uri": "https://tidal.com/track/1001",
        "label": "classic",
        "created_at": 100
    });
    hs.store.files.lock().unwrap().insert(
        "/pub/pubky.app/tags/LEGACY0000001".into(),
        serde_json::to_vec(&legacy_tag).unwrap(),
    );
    let _ = data::sync(&p1, &acct1).await;
    let (_, tag_rows) = call(&http, &b1, &k1, Method::GET, "/v1/tags", None).await;
    let leg = tag_rows["tags"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["label"] == "classic")
        .expect("legacy tag pulled");
    assert_eq!(leg["read_only"], true);
    let (st_del_leg, _) = call(&http, &b1, &k1, Method::DELETE, "/v1/tags?label=classic", None).await;
    assert_eq!(st_del_leg, 400);

    // Session missing `/pub/pubky.app/follows/:rw` (`b6`): info reports missing_capabilities and PUT follow fails 412
    let no_follow_caps = pm_pubky::homeserver::PHONE_CAPABILITIES
        .split(',')
        .filter(|c| !c.contains("follows"))
        .collect::<Vec<_>>()
        .join(",");
    let restricted_acct = hs.account_with_caps("no-follow-cookie", &no_follow_caps).await;
    p2.set_account(restricted_acct).await;
    let (st_i, inf2) = call(&http, &b2, &k2, Method::GET, "/v1/info", None).await;
    assert_eq!(st_i, 200);
    assert!(
        !inf2["missing_capabilities"].as_array().unwrap().is_empty(),
        "missing follow capability reported"
    );
    let ben = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    let (st_f, _) = call(
        &http,
        &b2,
        &k2,
        Method::PUT,
        &format!("/v1/profiles/{ben}/follow"),
        None,
    )
    .await;
    assert_eq!(st_f, 412, "follow refused when session lacks permission (b6)");

    t1.abort();
    t2.abort();
}

#[tokio::test]
async fn review_fixes_cover_remote_delete_share_edit_smart_and_faces() {
    ensure_nexus_standin().await;
    let dir = tempfile::tempdir().unwrap();
    let hs = MockHomeserver::start().await;
    let acct = hs.full_account().await;

    // Seed one local phone song on disk before opening Phone so `p.songs` loads it (`RUST_REVIEW` Medium #1)
    let track_uri = "https://tidal.com/track/42";
    std::fs::create_dir_all(dir.path().join("music")).unwrap();
    std::fs::write(
        dir.path().join("music/songs.json"),
        serde_json::to_vec(&vec![pm_offline::phone::songs::Song {
            id: 1,
            file: "1-local-dub.flac".into(),
            title: "Local Dub".into(),
            artists: vec!["Sefa".into()],
            album: Some("Dub EP".into()),
            album_artist: Some("Sefa".into()),
            year: Some(2020),
            track_no: Some(1),
            disc_no: None,
            duration_ms: Some(200_000),
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            bytes: 100,
            cover: None,
            canonical: Some(track_uri.into()),
        }])
        .unwrap(),
    )
    .unwrap();

    let p = open_phone(dir.path(), &hs.owner_z32());
    let (addr, srv) = pm_offline::phone::serve(p.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    let key = p.key().to_string();

    // 1. Offline Share + offline Edit BEFORE sync preserves local edit (`RUST_REVIEW` High #1)
    let (st, created) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "ShareThenEdit", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    assert_eq!(st, 200);
    let cid = created["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;

    let (st_v, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    assert_eq!(st_v, 200);
    let (st_add, _) = call(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": ["https://tidal.com/track/2"] })),
    )
    .await;
    assert_eq!(st_add, 200);
    data::sync(&p, &acct).await;

    let (st_g, got) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(st_g, 200);
    assert_eq!(got["summary"]["visibility"], "public");
    assert_eq!(
        got["playlist"]["items"].as_array().unwrap().len(),
        2,
        "offline edit kept after Share"
    );
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "public copy written to /pub/"
    );

    // 2. Offline edit on collection deleted on another device (with deletion mark) removes local copy instead of recreating (`RUST_REVIEW` High #2)
    {
        let mut files = hs.store.files.lock().unwrap();
        let gone_keys: Vec<String> = files
            .keys()
            .filter(|k| k.contains(&format!("/posts/{cid}/")))
            .cloned()
            .collect();
        for k in gone_keys {
            files.remove(&k);
        }
        files.insert(
            pm_pubky::v1::deleted_mark_path(&cid),
            serde_json::to_vec(&json!({ "deleted_at": pm_pubky::ids::now_micros() })).unwrap(),
        );
    }
    let (st_u, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}"),
        Some(json!({ "name": "Renamed While Deleted" })),
    )
    .await;
    assert_eq!(st_u, 200);
    data::sync(&p, &acct).await;
    let (st_after_del, _) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(st_after_del, 404, "deleted-elsewhere collection not resurrected");
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .all(|k| v1_is_only_mark(k, &cid)),
        "homeserver must remain free of recreated post (only deletion mark left)"
    );

    // 3. Local phone song + genre/plays/last_played/seeds smart rules (`RUST_REVIEW` Medium #1)
    let (st_pt, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": track_uri, "label": "dub" })),
    )
    .await;
    assert_eq!(st_pt, 200);

    for bad_rule in [
        json!({ "reach": "me", "tags": ["dub"], "rules": [{ "field": "genre", "op": "is", "value": "dub" }] }),
        json!({ "reach": "me", "tags": ["dub"], "rules": [{ "field": "plays", "op": "at_most", "value": 5 }] }),
        json!({ "reach": "me", "tags": ["dub"], "rules": [{ "field": "last_played", "op": "not_within_days", "value": 30 }] }),
        json!({ "reach": "me", "tags": ["dub"], "rules": [], "exclude": { "genres": ["dub"] } }),
    ] {
        let (st_p, prev) = call(
            &http,
            &base,
            &key,
            Method::POST,
            "/v1/smart/preview",
            Some(bad_rule),
        )
        .await;
        assert_eq!(st_p, 200);
        assert_eq!(
            prev["matched"], 0,
            "unsupported local fact rule must not match: {prev}"
        );
        assert!(
            prev["unchecked"].as_u64().unwrap_or(0) >= 1,
            "local song counted as unchecked: {prev}"
        );
    }

    let (st_seed, prev_seed) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart/preview",
        Some(json!({ "reach": "me", "tags": ["dub"], "seeds": [{ "kind": "artist", "id": 1 }] })),
    )
    .await;
    assert_eq!(st_seed, 200);
    assert_eq!(prev_seed["matched"], 0);
    assert!(prev_seed["network_note"].as_str().unwrap_or("").contains("node"));

    // 4. Unsupported album_id on DELETE /v1/tags returns 422 instead of deleting globally (`RUST_REVIEW` Low #2)
    let (st_bad_del, _) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        "/v1/tags?album_id=7&label=dub",
        None,
    )
    .await;
    assert_eq!(st_bad_del, 422);
    let (_, all_tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    assert!(
        all_tags["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["label"] == "dub"),
        "rejected album_id delete left #dub intact"
    );

    // 5. Batch /v1/profiles?ids=... + write_follow homeserver files (`FE_REVIEW` #1, `RUST_REVIEW` Low #5)
    let ben = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    let (st_f, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/profiles/{ben}/follow"),
        None,
    )
    .await;
    assert_eq!(st_f, 200);
    data::sync(&p, &acct).await;
    {
        let files = hs.store.files.lock().unwrap();
        assert!(
            files
                .keys()
                .any(|k| k.starts_with("/pub/social/v1/") && k.contains(ben)),
            "v1 follow written to homeserver: {:?}",
            files.keys().collect::<Vec<_>>()
        );
        assert!(
            files.contains_key(&format!("/pub/pubky.app/follows/{ben}")),
            "legacy follow written for Nexus"
        );
    }
    let (st_pb, cards) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/profiles?ids={ben},nonsense"),
        None,
    )
    .await;
    assert_eq!(st_pb, 200);
    let arr = cards.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], ben);
    assert_eq!(arr[0]["following"], true);

    // 6. Make private while Save is blocked (507): deletes /pub/ immediately, keeps synced:false until Save succeeds (`r2` Medium #1)
    let (st_mp_c, mp_created) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "PrivatePendingSave", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    assert_eq!(st_mp_c, 200);
    let mpid = mp_created["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{mpid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{mpid}"),
        Some(json!({ "name": "Offline Edited Before Private" })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{mpid}/visibility"),
        Some(json!({ "public": false })),
    )
    .await;
    hs.store.fail_priv_put_507.store(true, Ordering::SeqCst);
    let r_507 = data::sync(&p, &acct).await;
    assert!(r_507.error.is_some());
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{mpid}/"))),
        "Make private still deletes /pub/ under 507"
    );
    let (_, got_pending) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{mpid}"),
        None,
    )
    .await;
    assert_eq!(got_pending["summary"]["visibility"], "private");
    assert_eq!(
        got_pending["summary"]["synced"], false,
        "synced stays false while offline Save is still pending"
    );
    hs.store.fail_priv_put_507.store(false, Ordering::SeqCst);
    data::sync(&p, &acct).await;
    let (_, got_synced) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{mpid}"),
        None,
    )
    .await;
    assert_eq!(got_synced["summary"]["synced"], true);
    assert_eq!(got_synced["summary"]["name"], "Offline Edited Before Private");

    srv.abort();
}

fn v1_is_only_mark(path: &str, cid: &str) -> bool {
    !path.contains(&format!("/posts/{cid}/")) || path == pm_pubky::v1::deleted_mark_path(cid)
}

async fn phone_env() -> (
    tempfile::TempDir,
    MockHomeserver,
    Account,
    Arc<Phone>,
    String,
    String,
    tokio::task::JoinHandle<()>,
) {
    let hs = MockHomeserver::start().await;
    let acct = hs.full_account().await;
    let dir = tempfile::tempdir().unwrap();
    let phone = open_phone(dir.path(), &hs.owner_z32());
    let key = phone.key().to_string();
    let (addr, task) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    (dir, hs, acct, phone, base, key, task)
}

/// Shared node helper: pulls the exact files phone left on `MockHomeserver` using `v1::heads` +
/// `v1::micros_of`, adopts visibility only when a newer private version exists (`sync.rs` rule),
/// and performs the node's next edit leaving its files back in `store`.
fn node_pull_and_next_edit(
    store: &HsStore,
    owner: &pm_pubky::v1::PubkyId,
    id: &str,
    node_last_priv_micros: &mut i64,
    node_is_public: &mut bool,
    new_name: Option<&str>,
) {
    let files = store.files.lock().unwrap().clone();
    let priv_prefix = format!(
        "{}{id}/",
        pm_pubky::v1::posts_dir(pm_pubky::v1::Root::Priv, pm_pubky::v1::SOCIAL_NAMESPACE)
    );
    let pub_prefix = format!(
        "{}{id}/",
        pm_pubky::v1::posts_dir(pm_pubky::v1::Root::Pub, pm_pubky::v1::SOCIAL_NAMESPACE)
    );
    let priv_entries: Vec<String> = files
        .keys()
        .filter(|k| k.starts_with(&priv_prefix))
        .cloned()
        .collect();
    let pub_entries: Vec<String> = files
        .keys()
        .filter(|k| k.starts_with(&pub_prefix))
        .cloned()
        .collect();
    let deleted = pm_pubky::v1::deleted_marks(priv_entries.iter().cloned());
    assert!(!deleted.contains(id));
    let priv_heads = pm_pubky::v1::heads(priv_entries);
    let pub_heads = pm_pubky::v1::heads(pub_entries);
    let priv_head = priv_heads.get(id).expect("node expects private post");
    let head_micros = pm_pubky::v1::micros_of(&priv_head.edit_id).unwrap_or(0);
    let mut pl = if head_micros > *node_last_priv_micros {
        let bytes = &files[&priv_head.path];
        let p = pm_pubky::v1::read_own_playlist(bytes, id, &priv_head.edit_id).unwrap();
        *node_is_public = pub_heads.contains_key(id);
        *node_last_priv_micros = head_micros;
        p
    } else {
        let bytes = &files[&priv_head.path];
        pm_pubky::v1::read_own_playlist(bytes, id, &priv_head.edit_id).unwrap()
    };
    if let Some(name) = new_name {
        pl.name = name.into();
        pl.updated_at = pm_pubky::ids::now_micros();
        let post = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
        let next_priv_path = post
            .version_path(id, Some(&priv_head.edit_id), pm_pubky::v1::Root::Priv, owner)
            .unwrap();
        let (_, edit_id) = pm_pubky::v1::parse_version(&next_priv_path).unwrap();
        let body = serde_json::to_vec(&post.to_json()).unwrap();
        let mut map = store.files.lock().unwrap();
        map.insert(next_priv_path, body.clone());
        if *node_is_public {
            let (pub_path, pub_body) = match &post {
                pm_pubky::v1::V1Post::Social(s) => {
                    pm_pubky::v1::publish_plan(s, id, &edit_id, owner).unwrap()
                }
                pm_pubky::v1::V1Post::Music(_) => (
                    post.version_path(id, Some(&edit_id), pm_pubky::v1::Root::Pub, owner)
                        .unwrap(),
                    post.to_json(),
                ),
            };
            map.insert(pub_path, serde_json::to_vec(&pub_body).unwrap());
        }
        *node_last_priv_micros = pm_pubky::v1::micros_of(&edit_id).unwrap_or(*node_last_priv_micros);
    }
}

#[tokio::test]
async fn a_phone_keeps_and_uploads_again_as_private_what_is_missing_without_a_mark() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (st, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Missing No Mark", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    assert_eq!(st, 200);
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;
    assert!(hs
        .store
        .files
        .lock()
        .unwrap()
        .keys()
        .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))));

    // Wipe remote post files WITHOUT leaving a deleted.json mark (simulating reset / old node delete)
    hs.store
        .files
        .lock()
        .unwrap()
        .retain(|k, _| !k.contains(&format!("/posts/{cid}/")));

    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;

    let (st_g, got) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(st_g, 200, "collection missing without mark must be kept");
    assert_eq!(got["summary"]["visibility"], "private");
    let files = hs.store.files.lock().unwrap();
    assert!(
        files
            .keys()
            .any(|k| k.starts_with(&format!("/priv/social/v1/posts/{cid}/"))),
        "kept collection re-uploaded to /priv/"
    );
    assert!(
        files
            .keys()
            .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "re-uploaded collection stays private (never public without a tap)"
    );
    srv.abort();
}

#[tokio::test]
async fn an_offline_edit_does_not_make_a_deleted_collection_again() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (_, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Will Delete", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;

    // Another device deletes `cid` leaving the mark (even if a stray older version remains).
    {
        let mut files = hs.store.files.lock().unwrap();
        files.retain(|k, _| !k.contains(&format!("/posts/{cid}/")));
        files.insert(
            pm_pubky::v1::deleted_mark_path(&cid),
            serde_json::to_vec(&json!({ "deleted_at": pm_pubky::ids::now_micros() })).unwrap(),
        );
    }

    // Phone edits the collection offline before learning it was deleted.
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}"),
        Some(json!({ "name": "Offline Edit", "uris": ["https://tidal.com/track/2"] })),
    )
    .await;
    data::sync(&p, &acct).await;

    let (st_g, _) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(st_g, 404);
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .all(|k| v1_is_only_mark(k, &cid)),
        "offline edit must not recreate a collection with a deletion mark"
    );
    srv.abort();
}

#[tokio::test]
async fn make_private_on_the_phone_reaches_the_node_and_its_next_edit_stays_private() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let owner = pm_pubky::v1::PubkyId::try_from(hs.owner_z32().as_str()).unwrap();
    let (_, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Shared Then Private", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;

    let mut node_priv_micros = 0;
    let mut node_public = false;
    node_pull_and_next_edit(
        &hs.store,
        &owner,
        &cid,
        &mut node_priv_micros,
        &mut node_public,
        None,
    );
    assert!(node_public);

    // Phone makes private -> must write a new private version AND remove /pub/.
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": false })),
    )
    .await;
    data::sync(&p, &acct).await;

    node_pull_and_next_edit(
        &hs.store,
        &owner,
        &cid,
        &mut node_priv_micros,
        &mut node_public,
        Some("Node Next Edit"),
    );
    assert!(
        !node_public,
        "node must observe Make private via new /priv/ version"
    );
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "node's next edit after Make private must stay private"
    );
    srv.abort();
}

#[tokio::test]
async fn share_on_the_phone_reaches_the_node_and_its_next_edit_stays_public() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let owner = pm_pubky::v1::PubkyId::try_from(hs.owner_z32().as_str()).unwrap();
    let (_, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Private Then Shared", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;

    let mut node_priv_micros = 0;
    let mut node_public = true;
    node_pull_and_next_edit(
        &hs.store,
        &owner,
        &cid,
        &mut node_priv_micros,
        &mut node_public,
        None,
    );
    assert!(!node_public);

    // Phone shares -> must write new /priv/ version AND matching /pub/ version.
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;

    node_pull_and_next_edit(
        &hs.store,
        &owner,
        &cid,
        &mut node_priv_micros,
        &mut node_public,
        Some("Node Public Edit"),
    );
    assert!(node_public, "node must observe Share via new /priv/ version");
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "node's next edit after Share must keep /pub/ updated"
    );
    srv.abort();
}

#[tokio::test]
async fn share_then_edit_keeps_a_song_added_on_another_phone() {
    let (_dir, hs, acct, p1, base1, key1, srv1) = phone_env().await;
    let dir2 = tempfile::tempdir().unwrap();
    let p2 = open_phone(dir2.path(), &hs.owner_z32());
    let key2 = p2.key().to_string();
    let (addr2, srv2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
    let base2 = format!("http://{addr2}");
    let http = reqwest::Client::new();

    let (_, made) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Shared List", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p1, &acct).await;
    data::sync(&p2, &acct).await;

    // Phone 2 adds a song and shares; Phone 1 adds a song offline and shares -> 3-way merge keeps both.
    call(
        &http,
        &base2,
        &key2,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": ["https://tidal.com/track/2"] })),
    )
    .await;
    data::sync(&p2, &acct).await;

    call(
        &http,
        &base1,
        &key1,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    call(
        &http,
        &base1,
        &key1,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": ["https://tidal.com/track/3"] })),
    )
    .await;
    data::sync(&p1, &acct).await;

    let (_, got) = call(
        &http,
        &base1,
        &key1,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    let uris: Vec<&str> = got["playlist"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|i| i["uri"].as_str())
        .collect();
    assert!(uris.contains(&"https://tidal.com/track/1"));
    assert!(
        uris.contains(&"https://tidal.com/track/2"),
        "song from other phone kept: {uris:?}"
    );
    assert!(uris.contains(&"https://tidal.com/track/3"));
    assert_eq!(got["summary"]["visibility"], "public");
    srv1.abort();
    srv2.abort();
}

#[tokio::test]
async fn an_edit_during_a_write_keeps_the_songs_just_merged() {
    let (_dir, hs, acct, p1, base1, key1, srv1) = phone_env().await;
    let dir2 = tempfile::tempdir().unwrap();
    let p2 = open_phone(dir2.path(), &hs.owner_z32());
    let key2 = p2.key().to_string();
    let (addr2, srv2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
    let base2 = format!("http://{addr2}");
    let http = reqwest::Client::new();

    let (_, made) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Merge Race", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p1, &acct).await;
    data::sync(&p2, &acct).await;

    // Phone 2 adds track 2 remotely.
    call(
        &http,
        &base2,
        &key2,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": ["https://tidal.com/track/2"] })),
    )
    .await;
    data::sync(&p2, &acct).await;

    // Phone 1 adds track 3 locally; start sync and hold the PUT /priv/ answer cleanly via Notify.
    call(
        &http,
        &base1,
        &key1,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": ["https://tidal.com/track/3"] })),
    )
    .await;
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *hs.store.hold_put.lock().unwrap() = Some((
        format!("/priv/social/v1/posts/{cid}/"),
        entered.clone(),
        release.clone(),
    ));
    let sync_task = tokio::spawn({
        let p1 = p1.clone();
        let sync_acct = hs.full_account().await;
        async move { data::write_pending(&p1, &sync_acct).await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
        .await
        .unwrap();

    // Concurrent edit while PUT is held on the homeserver.
    call(
        &http,
        &base1,
        &key1,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": ["https://tidal.com/track/4"] })),
    )
    .await;
    release.notify_one();
    sync_task.await.unwrap();

    let (_, mid) = call(
        &http,
        &base1,
        &key1,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(
        mid["summary"]["synced"], false,
        "concurrent edit leaves collection unsynced and queued"
    );
    data::sync(&p1, &acct).await;

    let (_, final_pl) = call(
        &http,
        &base1,
        &key1,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    let uris: Vec<&str> = final_pl["playlist"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|i| i["uri"].as_str())
        .collect();
    assert!(uris.contains(&"https://tidal.com/track/1"));
    assert!(
        uris.contains(&"https://tidal.com/track/2"),
        "just-merged remote song 2 must survive concurrent edit: {uris:?}"
    );
    assert!(uris.contains(&"https://tidal.com/track/3"));
    assert!(uris.contains(&"https://tidal.com/track/4"));
    srv1.abort();
    srv2.abort();
}

#[tokio::test]
async fn a_rename_and_a_removed_song_there_survive_a_song_added_here() {
    let http = reqwest::Client::new();
    // Direction 1: renamed and removed song THERE (even if older updated_at), song added HERE.
    {
        let (_dir, hs, acct, p1, base1, key1, srv1) = phone_env().await;
        let dir2 = tempfile::tempdir().unwrap();
        let p2 = open_phone(dir2.path(), &hs.owner_z32());
        let key2 = p2.key().to_string();
        let (addr2, srv2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
        let base2 = format!("http://{addr2}");

        let (_, made) = call(
            &http,
            &base1,
            &key1,
            Method::POST,
            "/v1/playlists",
            Some(json!({ "name": "Original", "uris": ["https://tidal.com/track/1", "https://tidal.com/track/2"] })),
        )
        .await;
        let cid = made["summary"]["id"].as_str().unwrap().to_string();
        data::sync(&p1, &acct).await;
        data::sync(&p2, &acct).await;

        // There (Phone 2): rename + remove track/1 BEFORE Here adds track/3 (so Here is newer!).
        call(
            &http,
            &base2,
            &key2,
            Method::PUT,
            &format!("/v1/playlists/{cid}"),
            Some(json!({ "name": "Renamed There", "uris": ["https://tidal.com/track/2"] })),
        )
        .await;
        data::sync(&p2, &acct).await;

        call(
            &http,
            &base1,
            &key1,
            Method::POST,
            &format!("/v1/playlists/{cid}/items"),
            Some(json!({ "uris": ["https://tidal.com/track/3"] })),
        )
        .await;
        data::sync(&p1, &acct).await;

        let (_, got) = call(
            &http,
            &base1,
            &key1,
            Method::GET,
            &format!("/v1/playlists/{cid}"),
            None,
        )
        .await;
        assert_eq!(got["summary"]["name"], "Renamed There");
        let uris: Vec<&str> = got["playlist"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["uri"].as_str())
            .collect();
        assert!(
            !uris.contains(&"https://tidal.com/track/1"),
            "removed there stayed removed"
        );
        assert!(uris.contains(&"https://tidal.com/track/2"));
        assert!(uris.contains(&"https://tidal.com/track/3"));
        srv1.abort();
        srv2.abort();
    }

    // Direction 2: renamed and removed song HERE BEFORE song added THERE (so There is newer!).
    {
        let (_dir, hs, acct, p1, base1, key1, srv1) = phone_env().await;
        let dir2 = tempfile::tempdir().unwrap();
        let p2 = open_phone(dir2.path(), &hs.owner_z32());
        let key2 = p2.key().to_string();
        let (addr2, srv2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
        let base2 = format!("http://{addr2}");

        let (_, made) = call(
            &http,
            &base1,
            &key1,
            Method::POST,
            "/v1/playlists",
            Some(json!({ "name": "Original", "uris": ["https://tidal.com/track/1", "https://tidal.com/track/2"] })),
        )
        .await;
        let cid = made["summary"]["id"].as_str().unwrap().to_string();
        data::sync(&p1, &acct).await;
        data::sync(&p2, &acct).await;

        call(
            &http,
            &base1,
            &key1,
            Method::PUT,
            &format!("/v1/playlists/{cid}"),
            Some(json!({ "name": "Renamed Here", "uris": ["https://tidal.com/track/2"] })),
        )
        .await;

        call(
            &http,
            &base2,
            &key2,
            Method::POST,
            &format!("/v1/playlists/{cid}/items"),
            Some(json!({ "uris": ["https://tidal.com/track/3"] })),
        )
        .await;
        data::sync(&p2, &acct).await;
        data::sync(&p1, &acct).await;

        let (_, got) = call(
            &http,
            &base1,
            &key1,
            Method::GET,
            &format!("/v1/playlists/{cid}"),
            None,
        )
        .await;
        assert_eq!(got["summary"]["name"], "Renamed Here");
        let uris: Vec<&str> = got["playlist"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["uri"].as_str())
            .collect();
        assert!(
            !uris.contains(&"https://tidal.com/track/1"),
            "removed here stayed removed"
        );
        assert!(uris.contains(&"https://tidal.com/track/2"));
        assert!(uris.contains(&"https://tidal.com/track/3"));
        srv1.abort();
        srv2.abort();
    }
}

#[tokio::test]
async fn a_version_that_cannot_be_read_is_never_written_over() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (_, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Readable V1", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;

    // A newer version written by a future app that this phone cannot parse as a collection.
    let newer_edit = pm_pubky::ids::timestamp_id(pm_pubky::ids::now_micros() + 1_000_000);
    let newer_path = format!(
        "{}{cid}/{newer_edit}.json",
        pm_pubky::v1::posts_dir(pm_pubky::v1::Root::Priv, pm_pubky::v1::SOCIAL_NAMESPACE)
    );
    hs.store.files.lock().unwrap().insert(
        newer_path.clone(),
        br#"{"future_schema":99,"not":"a playlist"}"#.to_vec(),
    );

    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}"),
        Some(json!({ "name": "Local Edit Must Not Overwrite" })),
    )
    .await;
    hs.store.put_paths.lock().unwrap().clear();
    let rep = data::sync(&p, &acct).await;

    assert_eq!(
        rep.error.as_deref(),
        Some("This collection was changed by a newer version of the app. Update to edit it.")
    );
    assert_eq!(rep.left, 1, "pending edit remains queued");
    assert!(
        hs.store
            .put_paths
            .lock()
            .unwrap()
            .iter()
            .all(|path| !path.contains(&format!("/posts/{cid}/"))),
        "unreadable version must never be written over"
    );
    assert!(hs.store.files.lock().unwrap().contains_key(&newer_path));
    srv.abort();
}

#[tokio::test]
async fn a_tag_added_and_removed_while_the_homeserver_is_full_is_never_published() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let song = "https://tidal.com/browse/track/555";
    *hs.store.fail_put_507_sub.lock().unwrap() = Some("/social/v1/".into());

    // Tag added and bookmark added while homeserver returns 507.
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": song, "label": "dub" })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": song })),
    )
    .await;
    let rep1 = data::sync(&p, &acct).await;
    assert!(rep1.error.is_some());

    // Both removed before the homeserver ever saw them.
    call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/tags?uri={song}&label=dub"),
        None,
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/favourites?uri={song}"),
        None,
    )
    .await;

    *hs.store.fail_put_507_sub.lock().unwrap() = None;
    hs.store.put_paths.lock().unwrap().clear();
    hs.store.delete_paths.lock().unwrap().clear();
    let rep2 = data::sync(&p, &acct).await;
    assert_eq!(rep2.left, 0);
    assert!(
        hs.store
            .put_paths
            .lock()
            .unwrap()
            .iter()
            .all(|k| !k.contains("/social/v1/")),
        "neither tag nor bookmark written: {:?}",
        hs.store.put_paths.lock().unwrap()
    );
    // Rule 2: a delete may go out (404 counts as done), and nothing is there at the end.
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .all(|k| k == pm_appdata::paths::HOME_PATH),
        "no tag or bookmark files on homeserver: {:?}",
        hs.store.files.lock().unwrap().keys().collect::<Vec<_>>()
    );
    srv.abort();
}

#[tokio::test]
async fn a_rename_that_fails_half_way_keeps_every_song_tagged() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let s1 = "https://tidal.com/track/101";
    let s2 = "https://tidal.com/track/102";
    call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/bulk",
        Some(json!({ "uris": [s1, s2], "label": "oldtag" })),
    )
    .await;
    data::sync(&p, &acct).await;

    let (_, new1_id, _) = pm_pubky::v1::music_tag(s1, "newtag", pm_pubky::ids::now_micros()).unwrap();
    let (_, new2_id, _) = pm_pubky::v1::music_tag(s2, "newtag", pm_pubky::ids::now_micros()).unwrap();

    call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/rename",
        Some(json!({ "from": "oldtag", "to": "newtag" })),
    )
    .await;

    // Simulate halfway failure: newtag for s2 fails 507, newtag for s1 succeeds.
    *hs.store.fail_put_507_sub.lock().unwrap() = Some(new2_id.clone());
    data::sync(&p, &acct).await;

    let files = hs.store.files.lock().unwrap().clone();
    assert!(
        files.keys().any(|k| k.contains(&new1_id)),
        "newtag for s1 was written"
    );
    let old1_id = {
        let (_, id, _) = pm_pubky::v1::music_tag(s1, "oldtag", 1).unwrap();
        id
    };
    let old2_id = {
        let (_, id, _) = pm_pubky::v1::music_tag(s2, "oldtag", 1).unwrap();
        id
    };
    assert!(
        files.keys().all(|k| !k.contains(&old1_id)),
        "oldtag for s1 was deleted once newtag for s1 succeeded"
    );
    assert!(
        files.keys().any(|k| k.contains(&old2_id)),
        "oldtag for s2 MUST remain because newtag for s2 failed"
    );
    srv.abort();
}

#[tokio::test]
async fn a_failing_write_holds_back_only_the_same_thing() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (_, made_a) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Collection A (fails)", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let id_a = made_a["summary"]["id"].as_str().unwrap().to_string();
    let (_, made_b) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Collection B (succeeds)", "uris": ["https://tidal.com/track/2"] })),
    )
    .await;
    let id_b = made_b["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": "https://tidal.com/browse/track/3", "label": "ok" })),
    )
    .await;

    // Collection A fails with 500; Collection B and Tag must STILL succeed in the same pass.
    *hs.store.fail_put_err_sub.lock().unwrap() = Some((id_a.clone(), StatusCode::INTERNAL_SERVER_ERROR));
    let rep = data::sync(&p, &acct).await;
    assert!(rep.error.is_some());

    let files = hs.store.files.lock().unwrap();
    assert!(files.keys().all(|k| !k.contains(&format!("/posts/{id_a}/"))));
    assert!(files.keys().any(|k| k.contains(&format!("/posts/{id_b}/"))));
    assert!(files.keys().any(|k| k.starts_with("/pub/social/v1/tags/")));
    srv.abort();
}

#[tokio::test]
async fn make_private_goes_out_while_another_collection_cannot_be_written() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (_, made_a) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Already Public A", "uris": ["https://tidal.com/track/1"] })),
    )
    .await;
    let id_a = made_a["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{id_a}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;

    // Queue an un-writable Collection B BEFORE Make private on Collection A (no Save on A).
    call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Failing B", "uris": ["https://tidal.com/track/2"] })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{id_a}/visibility"),
        Some(json!({ "public": false })),
    )
    .await;

    hs.store.fail_priv_put_507.store(true, Ordering::SeqCst);
    let rep = data::sync(&p, &acct).await;
    assert!(rep.error.is_some());
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id_a}/"))),
        "Make private deleted /pub/ even while another collection failed 507"
    );
    srv.abort();
}

#[tokio::test]
async fn a_follow_without_permission_waits_aside_and_unfollow_cancels_it() {
    let hs = MockHomeserver::start().await;
    let dir = tempfile::tempdir().unwrap();
    let p = open_phone(dir.path(), &hs.owner_z32());
    // Session grants social v1 writes (so v1 follow succeeds) but lacks /pub/pubky.app/follows/:rw
    let no_fol_acct = hs
        .account_with_caps(
            "no-follows-cookie",
            "/pub/social/v1/:rw,/priv/social/v1/:rw,/priv/pubky.music/:rw",
        )
        .await;
    let key = p.key().to_string();
    let (addr, srv) = pm_offline::phone::serve(p.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // Follow while offline / before session caps are known, then connect session without follow permission.
    let ben = pubky::Keypair::random().public_key().z32();
    let (st_f, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/profiles/{ben}/follow"),
        None,
    )
    .await;
    assert_eq!(st_f, 200);
    p.set_account(no_fol_acct).await;

    let acct_ref = p.account().await.unwrap();
    let rep = data::sync(&p, &acct_ref).await;
    assert!(
        rep.error.is_none(),
        "missing follow cap must NOT fail sync pass: {rep:?}"
    );
    assert_eq!(rep.left, 0, "follow moved to follow_aside, not stuck in pending");
    assert!(hs
        .store
        .files
        .lock()
        .unwrap()
        .keys()
        .any(|k| k.starts_with("/pub/social/v1/follows/") && k.contains(&ben)));
    let disk1: data::Local =
        serde_json::from_slice(&std::fs::read(dir.path().join("data.json")).unwrap()).unwrap();
    assert!(disk1.follow_aside.contains_key(&ben));

    // Unfollow must cancel the aside follow with 200 instead of 412.
    let (st_uf, uf_body) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/profiles/{ben}/follow"),
        None,
    )
    .await;
    assert_eq!(st_uf, 200, "{uf_body}");
    let disk2: data::Local =
        serde_json::from_slice(&std::fs::read(dir.path().join("data.json")).unwrap()).unwrap();
    assert!(!disk2.follow_aside.contains_key(&ben));
    data::sync(&p, &acct_ref).await;
    assert!(hs.store.files.lock().unwrap().keys().all(|k| !k.contains(&ben)));
    srv.abort();
}

#[tokio::test]
async fn make_private_and_delete_remove_the_own_tags_on_that_collection() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();

    let make_pub_tagged = |name: &str| {
        let name = name.to_string();
        let http = http.clone();
        let base = base.clone();
        let key = key.clone();
        let p = p.clone();
        let hs_owner = hs.owner_z32();
        let acct = &acct;
        async move {
            let (_, made) = call(
                &http,
                &base,
                &key,
                Method::POST,
                "/v1/playlists",
                Some(json!({ "name": name, "uris": ["https://tidal.com/track/1"] })),
            )
            .await;
            let cid = made["summary"]["id"].as_str().unwrap().to_string();
            call(
                &http,
                &base,
                &key,
                Method::PUT,
                &format!("/v1/playlists/{cid}/visibility"),
                Some(json!({ "public": true })),
            )
            .await;
            data::sync(&p, acct).await;
            let col_uri = format!("pubky://{hs_owner}/pub/social/v1/posts/{cid}");
            let (st_t, _) = call(
                &http,
                &base,
                &key,
                Method::PUT,
                "/v1/tags",
                Some(json!({ "uri": col_uri, "label": "dub" })),
            )
            .await;
            assert_eq!(st_t, 200);
            data::sync(&p, acct).await;
            (cid, col_uri)
        }
    };

    let (cid1, uri1) = make_pub_tagged("Private Clean").await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid1}/visibility"),
        Some(json!({ "public": false })),
    )
    .await;
    data::sync(&p, &acct).await;
    let (_, tags1) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/tags?uri={uri1}"),
        None,
    )
    .await;
    assert!(tags1["tags"].as_array().unwrap().is_empty());

    let (cid2, uri2) = make_pub_tagged("Delete Clean").await;
    call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/playlists/{cid2}"),
        None,
    )
    .await;
    data::sync(&p, &acct).await;
    let (_, tags2) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/tags?uri={uri2}"),
        None,
    )
    .await;
    assert!(tags2["tags"].as_array().unwrap().is_empty());
    assert!(hs
        .store
        .files
        .lock()
        .unwrap()
        .keys()
        .all(|k| !k.starts_with("/pub/social/v1/tags/")));
    srv.abort();
}

#[tokio::test]
async fn a_left_out_artist_is_left_out_for_tagged_tidal_songs() {
    let tidal_srv = axum::Router::new().route(
        "/tracks/{id}",
        axum::routing::get(
            |axum::extract::Path(id): axum::extract::Path<String>| async move {
                let artist_name = if id == "111" {
                    "Excluded Artist"
                } else {
                    "Kept Artist"
                };
                axum::Json(json!({
                    "id": id.parse::<u64>().unwrap_or(1),
                    "title": format!("Song {id}"),
                    "duration": 200,
                    "artists": [{ "id": 1, "name": artist_name }],
                    "album": { "id": 10, "title": "Single", "releaseDate": "2023-01-01" }
                }))
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tidal_base = format!("http://{}", listener.local_addr().unwrap());
    let tidal_handle = tokio::spawn(async move { axum::serve(listener, tidal_srv).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let p = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: None,
        tidal: pm_offline::phone::TidalConf {
            v1_base: tidal_base,
            ..Default::default()
        },
    })
    .unwrap();
    pm_sources::tidal::full::update(p.store().as_ref(), |st| {
        st.enabled = true;
        st.quality = "high".into();
        st.session = serde_json::from_value(json!({
            "access_token": "tok",
            "refresh_token": "rt",
            "expires_at": pm_sources::now_unix() + 3600,
            "country_code": "US"
        }))
        .unwrap();
    });
    let key = p.key().to_string();
    let (addr, srv) = pm_offline::phone::serve(p).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    for id in ["111", "222"] {
        call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/tags",
            Some(json!({ "uri": format!("https://tidal.com/browse/track/{id}"), "label": "dub" })),
        )
        .await;
    }

    let (st, prev) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart/preview",
        Some(json!({
            "reach": "me",
            "tags": ["dub"],
            "rules": [],
            "exclude": { "artists": ["Excluded Artist"] }
        })),
    )
    .await;
    assert_eq!(st, 200, "{prev}");
    assert_eq!(prev["matched"], 1, "{prev}");
    let items = prev["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert!(items[0]["uri"].as_str().unwrap().contains("222"));

    srv.abort();
    tidal_handle.abort();
}

#[tokio::test]
async fn a_first_tag_sync_cut_off_goes_on_where_it_stopped() {
    let (dir, hs, acct, p, _base, _key, srv) = phone_env().await;
    let mut ids = Vec::new();
    {
        let mut files = hs.store.files.lock().unwrap();
        for i in 1..=24 {
            let uri = format!("https://tidal.com/browse/track/{}", 7000 + i);
            let (tag, id, path) = pm_pubky::v1::music_tag(&uri, "dub", 1_700_000_000_000_000 + i).unwrap();
            files.insert(path.clone(), serde_json::to_vec(&tag).unwrap());
            ids.push((id, path));
        }
    }
    ids.sort_by(|a, b| a.1.cmp(&b.1));
    let held_path = ids[18].1.clone();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *hs.store.hold_get.lock().unwrap() = Some((held_path, entered.clone(), release.clone()));

    let first = tokio::spawn({
        let p = p.clone();
        let first_acct = hs.full_account().await;
        async move { data::sync(&p, &first_acct).await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
        .await
        .unwrap();
    // Cut off the first sync after Batch 1 (16 tags) was saved and Batch 2 started!
    first.abort();
    let _ = first.await;

    let mid: data::Local =
        serde_json::from_slice(&std::fs::read(dir.path().join("data.json")).unwrap()).unwrap();
    assert_eq!(mid.tags.len(), 16, "first batch saved immediately");
    assert!(
        mid.tag_sync_cursor.is_some(),
        "cursor recorded where first sync stopped"
    );

    // Second sync goes on from cursor without re-reading the first 16 tag files.
    hs.store.get_paths.lock().unwrap().clear();
    data::sync(&p, &acct).await;

    let done: data::Local =
        serde_json::from_slice(&std::fs::read(dir.path().join("data.json")).unwrap()).unwrap();
    assert_eq!(done.tags.len(), 24, "remaining tags synced after resume");
    assert!(done.tag_sync_cursor.is_none());
    let second_gets = hs.store.get_paths.lock().unwrap().clone();
    for (_, path) in &ids[..16] {
        assert!(
            !second_gets.contains(path),
            "already-synced tag {path} must not be fetched again"
        );
    }
    srv.abort();
}

#[tokio::test]
async fn a_failed_public_copy_keeps_the_song_added_elsewhere() {
    let (_dir, hs, acct, p1, base1, key1, srv1) = phone_env().await;
    let dir2 = tempfile::tempdir().unwrap();
    let p2 = open_phone(dir2.path(), &hs.owner_z32());
    let key2 = p2.key().to_string();
    let (addr2, srv2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
    let base2 = format!("http://{addr2}");
    let http = reqwest::Client::new();

    let s1 = "https://tidal.com/track/1101";
    let s2 = "https://tidal.com/track/1102";
    let s3 = "https://tidal.com/track/1103";

    let (_, made) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Shared Retry", "uris": [s1] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base1,
        &key1,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p1, &acct).await;

    // Second phone syncs and adds S2 remotely.
    data::sync(&p2, &acct).await;
    call(
        &http,
        &base2,
        &key2,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": [s2] })),
    )
    .await;
    data::sync(&p2, &acct).await;

    // Phone 1 adds S3 before syncing, and its /pub/ copy gets 507 on write.
    call(
        &http,
        &base1,
        &key1,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": [s3] })),
    )
    .await;
    *hs.store.fail_put_507_sub.lock().unwrap() = Some(format!("/pub/social/v1/posts/{cid}/"));
    let rep1 = data::sync(&p1, &acct).await;
    assert!(rep1.error.is_some());

    let (_, mid) = call(
        &http,
        &base1,
        &key1,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(mid["summary"]["synced"], false);
    let mid_uris: Vec<&str> = mid["playlist"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["uri"].as_str().unwrap())
        .collect();
    assert!(
        mid_uris.contains(&s2),
        "merged S2 kept after failed /pub/: {mid_uris:?}"
    );
    assert!(
        mid_uris.contains(&s3),
        "phone S3 kept after failed /pub/: {mid_uris:?}"
    );

    // Next pass: /pub/ succeeds, and NO second /priv/ version is written (reuses edit id).
    *hs.store.fail_put_507_sub.lock().unwrap() = None;
    hs.store.put_paths.lock().unwrap().clear();
    let rep2 = data::sync(&p1, &acct).await;
    assert_eq!(rep2.left, 0, "{:?}", rep2.error);
    let puts = hs.store.put_paths.lock().unwrap().clone();
    assert!(
        puts.iter()
            .any(|p| p.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "next pass writes the public file: {puts:?}"
    );
    assert!(
        puts.iter()
            .all(|p| !p.starts_with(&format!("/priv/social/v1/posts/{cid}/"))),
        "next pass writes ONLY the public file, no second /priv/ version: {puts:?}"
    );

    let (_, fin) = call(
        &http,
        &base1,
        &key1,
        Method::GET,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(fin["summary"]["synced"], true);
    let fin_uris: Vec<&str> = fin["playlist"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["uri"].as_str().unwrap())
        .collect();
    assert!(fin_uris.contains(&s1) && fin_uris.contains(&s2) && fin_uris.contains(&s3));
    srv1.abort();
    srv2.abort();
}

#[tokio::test]
async fn make_private_goes_out_beside_a_version_that_cannot_be_read() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (_, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Unreadable Draft", "uris": ["https://tidal.com/track/1201"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;
    assert!(hs
        .store
        .files
        .lock()
        .unwrap()
        .keys()
        .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))));

    // A newer private version cannot be read (unreadable bytes).
    let newer_edit = pm_pubky::ids::timestamp_id(pm_pubky::ids::now_micros() + 10_000_000);
    let bad_path = format!("/priv/social/v1/posts/{cid}/{newer_edit}.json");
    hs.store
        .files
        .lock()
        .unwrap()
        .insert(bad_path.clone(), b"{not-json".to_vec());

    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": false })),
    )
    .await;
    let _rep = data::sync(&p, &acct).await;
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{cid}/"))),
        "Make private deletes /pub/ even when the newer private version cannot be read"
    );
    srv.abort();
}

#[tokio::test]
async fn a_tag_taken_back_while_its_write_is_on_the_way_is_gone_at_the_end() {
    // 1. Tag removed while its PUT is in flight.
    {
        let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
        let http = reqwest::Client::new();
        let song = "https://tidal.com/track/1301";
        call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/tags",
            Some(json!({ "uri": song, "label": "dub" })),
        )
        .await;
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *hs.store.hold_put.lock().unwrap() =
            Some(("/pub/social/v1/tags/".into(), entered.clone(), release.clone()));
        let task = tokio::spawn({
            let p = p.clone();
            let a = hs.full_account().await;
            async move { data::sync(&p, &a).await }
        });
        tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
            .await
            .unwrap();
        call(
            &http,
            &base,
            &key,
            Method::DELETE,
            &format!("/v1/tags?uri={song}&label=dub"),
            None,
        )
        .await;
        release.notify_one();
        let _ = task.await;
        data::sync(&p, &acct).await;
        assert!(
            hs.store
                .files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with("/pub/social/v1/tags/")),
            "tag taken back during in-flight write must be gone at the end"
        );
        srv.abort();
    }

    // 2. Own collection made private while its tag PUT is in flight.
    {
        let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
        let http = reqwest::Client::new();
        let (_, made) = call(
            &http,
            &base,
            &key,
            Method::POST,
            "/v1/playlists",
            Some(json!({ "name": "Tag Race", "uris": ["https://tidal.com/track/1302"] })),
        )
        .await;
        let cid = made["summary"]["id"].as_str().unwrap().to_string();
        call(
            &http,
            &base,
            &key,
            Method::PUT,
            &format!("/v1/playlists/{cid}/visibility"),
            Some(json!({ "public": true })),
        )
        .await;
        data::sync(&p, &acct).await;

        let curi = format!("pubky://{}/pub/social/v1/posts/{cid}", hs.owner_z32());
        call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/tags",
            Some(json!({ "uri": curi, "label": "ambient" })),
        )
        .await;
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *hs.store.hold_put.lock().unwrap() =
            Some(("/pub/social/v1/tags/".into(), entered.clone(), release.clone()));
        let task = tokio::spawn({
            let p = p.clone();
            let a = hs.full_account().await;
            async move { data::sync(&p, &a).await }
        });
        tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
            .await
            .unwrap();
        call(
            &http,
            &base,
            &key,
            Method::PUT,
            &format!("/v1/playlists/{cid}/visibility"),
            Some(json!({ "public": false })),
        )
        .await;
        release.notify_one();
        let _ = task.await;
        data::sync(&p, &acct).await;
        assert!(
            hs.store
                .files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with("/pub/social/v1/tags/")),
            "collection tag closed by Make private during in-flight PUT must be gone at the end"
        );
        srv.abort();
    }

    // 3. Bookmark removed while its PUT is in flight.
    {
        let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
        let http = reqwest::Client::new();
        let song = "https://tidal.com/track/1303";
        call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/favourites",
            Some(json!({ "uri": song })),
        )
        .await;
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *hs.store.hold_put.lock().unwrap() = Some((
            "/priv/social/v1/bookmarks/".into(),
            entered.clone(),
            release.clone(),
        ));
        let task = tokio::spawn({
            let p = p.clone();
            let a = hs.full_account().await;
            async move { data::sync(&p, &a).await }
        });
        tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
            .await
            .unwrap();
        call(
            &http,
            &base,
            &key,
            Method::DELETE,
            &format!("/v1/favourites?uri={song}"),
            None,
        )
        .await;
        release.notify_one();
        let _ = task.await;
        data::sync(&p, &acct).await;
        assert!(
            hs.store
                .files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with("/priv/social/v1/bookmarks/")),
            "bookmark removed during in-flight PUT must be gone at the end"
        );
        srv.abort();
    }
}

#[tokio::test]
async fn a_new_homeserver_gets_all_tags_again_after_one_new_tag() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let s1 = "https://tidal.com/track/1401";
    let s2 = "https://tidal.com/track/1402";
    let s3 = "https://tidal.com/track/1403";
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s1, "label": "dub" })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s2, "label": "ambient" })),
    )
    .await;
    data::sync(&p, &acct).await;

    // Homeserver wiped / moved to a new empty homeserver.
    hs.store.files.lock().unwrap().clear();
    // Person tags one new song before full sync.
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s3, "label": "techno" })),
    )
    .await;
    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;

    let (_, all_tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    let labels: Vec<&str> = all_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert!(
        labels.contains(&"dub") && labels.contains(&"ambient") && labels.contains(&"techno"),
        "all tags preserved: {labels:?}"
    );
    let tag_files = hs
        .store
        .files
        .lock()
        .unwrap()
        .keys()
        .filter(|k| k.starts_with("/pub/social/v1/tags/"))
        .count();
    assert_eq!(tag_files, 3, "all 3 tags uploaded to new homeserver");
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .contains_key(pm_appdata::paths::HOME_PATH),
        "home.json marker written once emptied tags finish"
    );
    srv.abort();
}

#[tokio::test]
async fn a_tag_removed_elsewhere_goes_while_others_are_still_there() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let s1 = "https://tidal.com/track/1501";
    let s2 = "https://tidal.com/track/1502";
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s1, "label": "keep" })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s2, "label": "gone" })),
    )
    .await;
    data::sync(&p, &acct).await;

    // Remove the "gone" tag file on the homeserver while "keep" remains in seen.
    let gone_path = hs
        .store
        .files
        .lock()
        .unwrap()
        .iter()
        .find(|(k, v)| k.starts_with("/pub/social/v1/tags/") && String::from_utf8_lossy(v).contains("gone"))
        .map(|(k, _)| k.clone())
        .unwrap();
    hs.store.files.lock().unwrap().remove(&gone_path);
    data::sync(&p, &acct).await;

    let (_, all_tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    let labels: Vec<&str> = all_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(
        labels,
        vec!["keep"],
        "removed tag dropped while kept one stayed: {labels:?}"
    );
    srv.abort();
}

#[tokio::test]
async fn one_new_smart_collection_does_not_delete_the_others() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (_, s1) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Mix 1", "reach": "me", "tags": ["dub"] })),
    )
    .await;
    let (_, s2) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Mix 2", "reach": "me", "tags": ["ambient"] })),
    )
    .await;
    let s1_id = s1["id"].as_str().unwrap().to_string();
    let s2_id = s2["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;

    // 1. Remote prefs.json written without Mix 2 (missing), PLUS an older copy of Mix 1.
    let prefs_path = "/priv/pubky.music/prefs.json";
    hs.store.files.lock().unwrap().insert(
        prefs_path.into(),
        serde_json::to_vec(&json!({
            "updated_at": (pm_pubky::ids::now_micros() / 1_000_000) + 120,
            "smart_collections": {
                s1_id.clone(): {
                    "id": s1_id,
                    "name": "Mix 1 Old Copy",
                    "reach": "me",
                    "tags": ["dub"],
                    "updated_at": 1
                }
            }
        }))
        .unwrap(),
    );

    // 2. Person adds Mix 3 locally and syncs.
    let _ = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Mix 3", "reach": "me", "tags": ["techno"] })),
    )
    .await;
    data::sync(&p, &acct).await;

    let (_, smarts) = call(&http, &base, &key, Method::GET, "/v1/smart", None).await;
    let names: Vec<&str> = smarts
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["name"].as_str().unwrap())
        .collect();
    assert!(
        names.contains(&"Mix 1") && names.contains(&"Mix 2") && names.contains(&"Mix 3"),
        "missing/older smart collections kept: {names:?}"
    );
    let _ = s2_id;
    srv.abort();
}

#[tokio::test]
async fn a_smart_collection_deleted_on_one_phone_goes_on_the_other() {
    let (_dir, hs, acct, p1, base1, key1, srv1) = phone_env().await;
    let dir2 = tempfile::tempdir().unwrap();
    let p2 = open_phone(dir2.path(), &hs.owner_z32());
    let key2 = p2.key().to_string();
    let (addr2, srv2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
    let base2 = format!("http://{addr2}");
    let http = reqwest::Client::new();

    let (_, s1) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Delete Me", "reach": "me", "tags": ["dub"] })),
    )
    .await;
    let sid = s1["id"].as_str().unwrap().to_string();
    data::sync(&p1, &acct).await;
    data::sync(&p2, &acct).await;

    let (_, list2) = call(&http, &base2, &key2, Method::GET, "/v1/smart", None).await;
    assert_eq!(list2.as_array().unwrap().len(), 1);

    // Delete on Phone 1 and sync -> tombstone written; Phone 2 deletes it on next sync.
    call(
        &http,
        &base1,
        &key1,
        Method::DELETE,
        &format!("/v1/smart/{sid}"),
        None,
    )
    .await;
    data::sync(&p1, &acct).await;
    data::sync(&p2, &acct).await;

    let (_, list2_after) = call(&http, &base2, &key2, Method::GET, "/v1/smart", None).await;
    assert!(
        list2_after.as_array().unwrap().is_empty(),
        "smart collection deleted on other phone: {list2_after}"
    );
    srv1.abort();
    srv2.abort();
}

#[tokio::test]
async fn deleting_a_collection_on_the_phone_leaves_the_mark() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let (_, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Mark Check", "uris": ["https://tidal.com/track/1601"] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{cid}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;

    let (st_d, _) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/playlists/{cid}"),
        None,
    )
    .await;
    assert_eq!(st_d, 204);
    data::sync(&p, &acct).await;

    let files = hs.store.files.lock().unwrap();
    assert!(
        files.contains_key(&pm_pubky::v1::deleted_mark_path(&cid)),
        "deleting on phone must leave deleted.json mark"
    );
    assert!(
        files.keys().all(|k| v1_is_only_mark(k, &cid)),
        "all versions removed beside mark"
    );
    srv.abort();
}

#[tokio::test]
async fn a_first_sync_of_collections_cut_off_goes_on_where_it_stopped() {
    let (dir, hs, acct, p, _base, _key, srv) = phone_env().await;
    let mut ids = Vec::new();
    {
        let mut files = hs.store.files.lock().unwrap();
        for i in 1..=12i64 {
            let ts = 1_792_555_000_000_000 + i * 1_000_000;
            let cid = pm_pubky::ids::timestamp_id(ts);
            let mut pl = pm_pubky::schemas::Playlist::new(format!("Col {i}"), None, None, vec![]);
            pl.created_at = ts;
            pl.updated_at = ts;
            let obj = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
            let path = format!("/priv/social/v1/posts/{cid}/{cid}.json");
            files.insert(path.clone(), serde_json::to_vec(&obj.to_json()).unwrap());
            ids.push((cid, path));
        }
    }
    ids.sort_by(|a, b| a.0.cmp(&b.0));
    let held_path = ids[9].1.clone();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *hs.store.hold_get.lock().unwrap() = Some((held_path, entered.clone(), release.clone()));

    let first = tokio::spawn({
        let p = p.clone();
        let a = hs.full_account().await;
        async move { data::sync(&p, &a).await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
        .await
        .unwrap();
    first.abort();
    let _ = first.await;

    let mid: data::Local =
        serde_json::from_slice(&std::fs::read(dir.path().join("data.json")).unwrap()).unwrap();
    assert_eq!(mid.playlists.len(), 8, "first batch of 8 saved before cut-off");

    hs.store.get_paths.lock().unwrap().clear();
    data::sync(&p, &acct).await;

    let done: data::Local =
        serde_json::from_slice(&std::fs::read(dir.path().join("data.json")).unwrap()).unwrap();
    assert_eq!(
        done.playlists.len(),
        12,
        "remaining collections fetched on resume"
    );
    let second_gets = hs.store.get_paths.lock().unwrap().clone();
    for (_, path) in &ids[..8] {
        assert!(
            !second_gets.contains(path),
            "first batch collection {path} must not be fetched again"
        );
    }
    srv.abort();
}

#[tokio::test]
async fn a_shared_collection_gets_its_song_names() {
    let tidal_srv = axum::Router::new().route(
        "/tracks/{id}",
        axum::routing::get(
            |axum::extract::Path(id): axum::extract::Path<String>| async move {
                axum::Json(json!({
                    "id": id.parse::<u64>().unwrap_or(1),
                    "title": format!("Shared Track {id}"),
                    "duration": 185,
                    "artists": [{ "id": 1, "name": "Shared Artist" }],
                    "album": { "id": 10, "title": "Shared Single", "releaseDate": "2024-01-01" }
                }))
            },
        ),
    );
    let t_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tidal_base = format!("http://{}", t_listener.local_addr().unwrap());
    let tidal_handle = tokio::spawn(async move { axum::serve(t_listener, tidal_srv).await.unwrap() });

    let hs = MockHomeserver::start().await;
    let acct = hs.full_account().await;
    let dir = tempfile::tempdir().unwrap();
    let p = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: Some(hs.owner_z32()),
        tidal: pm_offline::phone::TidalConf {
            v1_base: tidal_base,
            ..Default::default()
        },
    })
    .unwrap();
    p.set_homeserver_for_test(acct.hs.clone());
    pm_sources::tidal::full::update(p.store().as_ref(), |st| {
        st.enabled = true;
        st.quality = "high".into();
        st.session = serde_json::from_value(json!({
            "access_token": "tok",
            "refresh_token": "rt",
            "expires_at": pm_sources::now_unix() + 3600,
            "country_code": "US"
        }))
        .unwrap();
    });
    let ts = 1_792_556_000_000_000i64;
    let cid = pm_pubky::ids::timestamp_id(ts);
    let song = pm_model::MusicUri::parse("https://tidal.com/track/555").unwrap();
    let mut pl = pm_pubky::schemas::Playlist::new(
        "Shared Names",
        None,
        None,
        vec![pm_pubky::schemas::PlaylistItem::new(&song)],
    );
    pl.created_at = ts;
    pl.updated_at = ts;
    let obj = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
    hs.store.files.lock().unwrap().insert(
        format!("/pub/social/v1/posts/{cid}/{cid}.json"),
        serde_json::to_vec(&obj.to_json()).unwrap(),
    );

    let key = p.key().to_string();
    let (addr, srv) = pm_offline::phone::serve(p).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    let (st_pf, pf) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/shared/{}/playlists/{cid}/play-from", hs.owner_z32()),
        None,
    )
    .await;
    assert_eq!(st_pf, 200, "{pf}");
    assert_eq!(pf["items"][0]["title"], "Shared Track 555", "{pf}");
    assert_eq!(pf["items"][0]["artist"], "Shared Artist", "{pf}");

    srv.abort();
    tidal_handle.abort();
}

#[tokio::test]
async fn an_edited_collection_on_an_emptied_homeserver_keeps_all_tags_and_bookmarks() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let s1 = "https://tidal.com/track/1701";
    let s2 = "https://tidal.com/track/1702";
    let bm = "https://tidal.com/track/1703";

    let (_, made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Existing Mix", "uris": [s1] })),
    )
    .await;
    let cid = made["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s1, "label": "dub" })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": bm })),
    )
    .await;
    data::sync(&p, &acct).await;
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .contains_key(pm_appdata::paths::HOME_PATH),
        "first pass writes home.json"
    );

    // Homeserver is emptied, then existing collection is edited before the next sync.
    hs.store.files.lock().unwrap().clear();
    call(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{cid}/items"),
        Some(json!({ "uris": [s2] })),
    )
    .await;

    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;

    let (_, all_tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    let labels: Vec<&str> = all_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(labels, vec!["dub"], "all tags kept on emptied homeserver");

    let (_, favs) = call(&http, &base, &key, Method::GET, "/v1/favourites", None).await;
    let uris: Vec<&str> = favs["uris"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u.as_str().unwrap())
        .collect();
    assert_eq!(uris, vec![bm], "all bookmarks kept on emptied homeserver");

    let files = hs.store.files.lock().unwrap();
    assert!(files.keys().any(|k| k.starts_with("/pub/social/v1/tags/")));
    assert!(files.keys().any(|k| k.starts_with("/priv/social/v1/bookmarks/")));
    assert!(files.contains_key(pm_appdata::paths::HOME_PATH));
    srv.abort();
}

#[tokio::test]
async fn deleting_the_only_old_thing_keeps_a_new_share_public() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();

    let (_, old_col) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Test", "uris": ["https://tidal.com/track/1711"] })),
    )
    .await;
    let old_id = old_col["summary"]["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;

    // Delete the only old thing, create Party and Share it.
    let (st_d, _) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/playlists/{old_id}"),
        None,
    )
    .await;
    assert_eq!(st_d, 204);
    let (_, party) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Party", "uris": ["https://tidal.com/track/1712"] })),
    )
    .await;
    let party_id = party["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{party_id}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;

    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;

    let (_, got) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{party_id}"),
        None,
    )
    .await;
    assert_eq!(got["summary"]["visibility"], "public");
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{party_id}/"))),
        "new Share stays public after deleting the only old thing"
    );
    srv.abort();
}

#[tokio::test]
async fn the_last_tag_removed_elsewhere_stays_removed() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let s1 = "https://tidal.com/track/1721";
    let bm = "https://tidal.com/track/1722";

    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s1, "label": "dub" })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": bm })),
    )
    .await;
    data::sync(&p, &acct).await;

    // Another device removes the last tag and the last bookmark on the same homeserver.
    hs.store.files.lock().unwrap().retain(|k, _| {
        !k.starts_with("/pub/social/v1/tags/") && !k.starts_with("/priv/social/v1/bookmarks/")
    });

    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;

    let (_, all_tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    assert!(
        all_tags["tags"].as_array().unwrap().is_empty(),
        "last tag removed elsewhere must stay removed: {all_tags}"
    );
    let (_, favs) = call(&http, &base, &key, Method::GET, "/v1/favourites", None).await;
    assert!(
        favs["uris"].as_array().unwrap().is_empty(),
        "last bookmark removed elsewhere must stay removed: {favs}"
    );
    let files = hs.store.files.lock().unwrap();
    assert!(files.keys().all(|k| !k.starts_with("/pub/social/v1/tags/")));
    assert!(files.keys().all(|k| !k.starts_with("/priv/social/v1/bookmarks/")));
    srv.abort();
}

#[tokio::test]
async fn a_second_phone_believes_the_homeserver_the_first_one_filled() {
    let hs = MockHomeserver::start().await;
    let acct1 = hs
        .account_with_caps("p1-cookie", pm_pubky::homeserver::PHONE_CAPABILITIES)
        .await;
    let dir1 = tempfile::tempdir().unwrap();
    let p1 = open_phone(dir1.path(), &hs.owner_z32());
    p1.set_homeserver_for_test(acct1.hs.clone());
    let k1 = p1.key().to_string();
    let (a1, s1_srv) = pm_offline::phone::serve(p1.clone()).await.unwrap();
    let b1 = format!("http://{a1}");

    let acct2b = hs
        .account_with_caps("p2b-cookie", pm_pubky::homeserver::PHONE_CAPABILITIES)
        .await;
    let dir2b = tempfile::tempdir().unwrap();
    let p2b = open_phone(dir2b.path(), &hs.owner_z32());
    p2b.set_homeserver_for_test(acct2b.hs.clone());
    let k2b = p2b.key().to_string();
    let (a2b, s2b_srv) = pm_offline::phone::serve(p2b.clone()).await.unwrap();
    let b2b = format!("http://{a2b}");

    let http = reqwest::Client::new();
    let keep_song = "https://tidal.com/track/1731";
    let bm = "https://tidal.com/track/1733";
    let old_song = "https://tidal.com/track/1734";

    call(
        &http,
        &b1,
        &k1,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": keep_song, "label": "keep" })),
    )
    .await;
    call(
        &http,
        &b1,
        &k1,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": bm })),
    )
    .await;
    data::sync(&p1, &acct1).await;

    // Phone 2b synced to the first homeserver and also had its own synced `old` tag before reset.
    data::sync(&p2b, &acct2b).await;
    call(
        &http,
        &b2b,
        &k2b,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": old_song, "label": "old" })),
    )
    .await;
    data::sync(&p2b, &acct2b).await;

    // Homeserver emptied; Phone 1 fills it again first (queues in pass 1, uploads in pass 2).
    hs.store.files.lock().unwrap().clear();
    data::sync(&p1, &acct1).await;
    data::sync(&p1, &acct1).await;
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .contains_key(pm_appdata::paths::HOME_PATH),
        "first phone writes home.json"
    );

    // Phone 2b's first pass there: sees another id, keeps and queues its own `old` tag, takes home id.
    data::sync(&p2b, &acct2b).await;
    let (_, p2b_tags_after_first) = call(&http, &b2b, &k2b, Method::GET, "/v1/tags", None).await;
    let labels_first: Vec<&str> = p2b_tags_after_first["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert!(
        labels_first.contains(&"keep") && labels_first.contains(&"old"),
        "second phone keeps its own old tag in first pass there: {labels_first:?}"
    );
    // Phone 2b's pending upload (woken by data_soon after first pass) puts `old` onto the homeserver.
    data::write_pending(&p2b, &acct2b).await;
    let old_id = pm_pubky::v1::music_tag(old_song, "old", 1).unwrap().1;
    let old_path = pm_pubky::tags_util::v1_tag_path(&old_id);
    assert!(
        hs.store.files.lock().unwrap().contains_key(&old_path),
        "second phone's old tag is uploaded after its first pass"
    );

    // From the second pass on, Phone 2b believes the listing: removing `keep` elsewhere drops it on 2b.
    call(
        &http,
        &b1,
        &k1,
        Method::DELETE,
        &format!("/v1/tags?uri={keep_song}&label=keep"),
        None,
    )
    .await;
    data::sync(&p1, &acct1).await;
    data::sync(&p2b, &acct2b).await;
    let (_, p2b_tags_after_second) = call(&http, &b2b, &k2b, Method::GET, "/v1/tags", None).await;
    let labels_second: Vec<&str> = p2b_tags_after_second["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(
        labels_second,
        vec!["old"],
        "from second pass on, second phone believes the listing: {labels_second:?}"
    );
    s1_srv.abort();
    s2b_srv.abort();
}

#[tokio::test]
async fn a_tag_on_a_followed_collection_arrives_on_a_new_phone() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();

    let author = Keypair::random().public_key().z32();
    let followed_cid = pm_pubky::ids::timestamp_id(1_792_560_000_000_000);
    let unknown_cid = pm_pubky::ids::timestamp_id(1_792_560_001_000_000);
    let followed_uri = format!("pubky://{author}/pub/social/v1/posts/{followed_cid}");
    let unknown_uri = format!("pubky://{author}/pub/social/v1/posts/{unknown_cid}");

    let (bm_obj, bm_path) = pm_pubky::v1::bookmark_of(&followed_uri, 100).unwrap();
    let (ftag, _, ftag_path) = pm_pubky::v1::music_tag(&followed_uri, "dub", 101).unwrap();
    let (utag, _, utag_path) = pm_pubky::v1::music_tag(&unknown_uri, "mystery", 102).unwrap();
    {
        let mut files = hs.store.files.lock().unwrap();
        files.insert(bm_path, serde_json::to_vec(&bm_obj).unwrap());
        files.insert(ftag_path.clone(), serde_json::to_vec(&ftag).unwrap());
        files.insert(utag_path.clone(), serde_json::to_vec(&utag).unwrap());
    }

    // Pass 1: bookmarks fail to list -> tag on followed collection is temporarily noted as skipped post.
    *hs.store.fail_get_err_sub.lock().unwrap() = Some((
        "/priv/social/v1/bookmarks/".into(),
        StatusCode::INTERNAL_SERVER_ERROR,
    ));
    data::sync(&p, &acct).await;
    *hs.store.fail_get_err_sub.lock().unwrap() = None;

    // Passes 2 and 3: bookmarks arrive -> tag on followed collection is read and arrives;
    // tag on unknown post is read once across all three passes.
    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;

    let (_, all_tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    let labels: Vec<&str> = all_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert!(
        labels.contains(&"dub"),
        "tag on followed collection must arrive on new phone: {labels:?}"
    );
    assert!(!labels.contains(&"mystery"), "unknown post tag stays skipped");

    let unknown_gets = hs
        .store
        .get_paths
        .lock()
        .unwrap()
        .iter()
        .filter(|path| *path == &utag_path)
        .count();
    assert_eq!(
        unknown_gets, 1,
        "tag on unknown post must be read only once across three passes"
    );
    srv.abort();
}

#[tokio::test]
async fn bookmarks_arrive_while_a_tag_file_cannot_be_read() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let bm = "https://tidal.com/track/1741";
    let tagged_song = "https://tidal.com/track/1742";

    let (bm_obj, bm_path) = pm_pubky::v1::bookmark_of(bm, 200).unwrap();
    let (tag_obj, _, tag_path) = pm_pubky::v1::music_tag(tagged_song, "dub", 201).unwrap();
    {
        let mut files = hs.store.files.lock().unwrap();
        files.insert(bm_path, serde_json::to_vec(&bm_obj).unwrap());
        files.insert(tag_path.clone(), serde_json::to_vec(&tag_obj).unwrap());
    }
    *hs.store.fail_get_err_sub.lock().unwrap() = Some((tag_path, StatusCode::INTERNAL_SERVER_ERROR));

    data::sync(&p, &acct).await;

    let (_, favs) = call(&http, &base, &key, Method::GET, "/v1/favourites", None).await;
    let uris: Vec<&str> = favs["uris"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u.as_str().unwrap())
        .collect();
    assert_eq!(
        uris,
        vec![bm],
        "bookmarks must arrive even while a tag file cannot be read"
    );
    srv.abort();
}

#[tokio::test]
async fn an_empty_phone_first_on_a_new_homeserver_costs_nothing() {
    let hs = MockHomeserver::start().await;
    let acct_a = hs
        .account_with_caps("a-cookie", pm_pubky::homeserver::PHONE_CAPABILITIES)
        .await;
    let dir_a = tempfile::tempdir().unwrap();
    let p_a = open_phone(dir_a.path(), &hs.owner_z32());
    p_a.set_homeserver_for_test(acct_a.hs.clone());
    let k_a = p_a.key().to_string();
    let (addr_a, srv_a) = pm_offline::phone::serve(p_a.clone()).await.unwrap();
    let base_a = format!("http://{addr_a}");

    let acct_c = hs
        .account_with_caps("c-cookie", pm_pubky::homeserver::PHONE_CAPABILITIES)
        .await;
    let dir_c = tempfile::tempdir().unwrap();
    let p_c = open_phone(dir_c.path(), &hs.owner_z32());
    p_c.set_homeserver_for_test(acct_c.hs.clone());
    let k_c = p_c.key().to_string();
    let (addr_c, srv_c) = pm_offline::phone::serve(p_c.clone()).await.unwrap();
    let base_c = format!("http://{addr_c}");

    let http = reqwest::Client::new();
    let s1 = "https://tidal.com/track/1801";
    let s2 = "https://tidal.com/track/1802";
    let bm_song = "https://tidal.com/track/1803";
    let friend = Keypair::random().public_key().z32();
    let cid = pm_pubky::ids::timestamp_id(1_792_570_000_000_000);
    let followed_col = format!("pubky://{friend}/pub/social/v1/posts/{cid}");

    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s1, "label": "dub" })),
    )
    .await;
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s2, "label": "roots" })),
    )
    .await;
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": bm_song })),
    )
    .await;
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": followed_col })),
    )
    .await;
    let (st_sm, _) = call(
        &http,
        &base_a,
        &k_a,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Dub Mix", "tags": ["dub"], "reach": "me" })),
    )
    .await;
    assert_eq!(st_sm, 201);
    data::sync(&p_a, &acct_a).await;

    // Homeserver is emptied; fresh empty phone C syncs first (writes home.json).
    hs.store.files.lock().unwrap().clear();
    data::sync(&p_c, &acct_c).await;
    assert!(
        hs.store
            .files
            .lock()
            .unwrap()
            .contains_key(pm_appdata::paths::HOME_PATH),
        "empty phone C writes home.json"
    );

    // Phone A syncs (queues missing items and takes C's id), then flushes writes.
    data::sync(&p_a, &acct_a).await;
    data::sync(&p_a, &acct_a).await;

    let (_, tags_a) = call(&http, &base_a, &k_a, Method::GET, "/v1/tags", None).await;
    let labels_a: Vec<&str> = tags_a["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert!(
        labels_a.contains(&"dub") && labels_a.contains(&"roots"),
        "A keeps all tags: {labels_a:?}"
    );
    let (_, favs_a) = call(&http, &base_a, &k_a, Method::GET, "/v1/favourites", None).await;
    let uris_a: Vec<&str> = favs_a["uris"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u.as_str().unwrap())
        .collect();
    assert!(
        uris_a.contains(&bm_song) && uris_a.contains(&followed_col.as_str()),
        "A keeps all bookmarks including followed collection: {uris_a:?}"
    );
    let (_, smart_a) = call(&http, &base_a, &k_a, Method::GET, "/v1/smart", None).await;
    assert_eq!(smart_a.as_array().unwrap().len(), 1, "A keeps smart collection");

    {
        let files = hs.store.files.lock().unwrap();
        let tag_files = files
            .keys()
            .filter(|k| k.starts_with("/pub/social/v1/tags/"))
            .count();
        let bm_files = files
            .keys()
            .filter(|k| k.starts_with("/priv/social/v1/bookmarks/"))
            .count();
        assert_eq!(tag_files, 2, "both tags on homeserver");
        assert_eq!(bm_files, 2, "both bookmarks on homeserver");
        let prefs: Value =
            serde_json::from_slice(files.get(pm_pubky::homeserver::PREFS_PATH).unwrap()).unwrap();
        assert_eq!(
            prefs["smart_collections"].as_object().unwrap().len(),
            1,
            "smart collection on homeserver: {prefs}"
        );
    }

    // C syncs, removes one tag and one bookmark, and syncs again.
    data::sync(&p_c, &acct_c).await;
    call(
        &http,
        &base_c,
        &k_c,
        Method::DELETE,
        &format!("/v1/tags?uri={s2}&label=roots"),
        None,
    )
    .await;
    call(
        &http,
        &base_c,
        &k_c,
        Method::DELETE,
        &format!("/v1/favourites?uri={bm_song}"),
        None,
    )
    .await;
    data::sync(&p_c, &acct_c).await;

    // A's next pass believes C's home id and drops the removed tag and bookmark.
    data::sync(&p_a, &acct_a).await;
    let (_, tags_a2) = call(&http, &base_a, &k_a, Method::GET, "/v1/tags", None).await;
    let labels_a2: Vec<&str> = tags_a2["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(labels_a2, vec!["dub"], "removed tag gone on A: {labels_a2:?}");
    let (_, favs_a2) = call(&http, &base_a, &k_a, Method::GET, "/v1/favourites", None).await;
    let uris_a2: Vec<&str> = favs_a2["uris"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u.as_str().unwrap())
        .collect();
    assert_eq!(
        uris_a2,
        vec![followed_col.as_str()],
        "removed bookmark gone on A: {uris_a2:?}"
    );

    srv_a.abort();
    srv_c.abort();
}

#[tokio::test]
async fn a_phone_without_an_id_fills_a_new_homeserver() {
    let hs = MockHomeserver::start().await;
    let old_caps = pm_pubky::homeserver::PHONE_CAPABILITIES
        .split(',')
        .filter(|c| !c.contains("home.json"))
        .collect::<Vec<_>>()
        .join(",");
    let old_acct = hs.account_with_caps("old-cookie", &old_caps).await;
    let dir = tempfile::tempdir().unwrap();
    let p = open_phone(dir.path(), &hs.owner_z32());
    p.set_homeserver_for_test(old_acct.hs.clone());
    let key = p.key().to_string();
    let (addr, srv) = pm_offline::phone::serve(p.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    let s1 = "https://tidal.com/track/1811";
    let bm = "https://tidal.com/track/1812";
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s1, "label": "dub" })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": bm })),
    )
    .await;
    call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Old Caps Smart", "tags": ["dub"], "reach": "me" })),
    )
    .await;

    // Sync while home.json answers 403 (read and write): data syncs, no home.json written.
    data::sync(&p, &old_acct).await;
    assert!(
        !hs.store
            .files
            .lock()
            .unwrap()
            .contains_key(pm_appdata::paths::HOME_PATH),
        "home.json not written under 403"
    );

    // Homeserver is emptied; user signs in again with the home.json permission.
    hs.store.files.lock().unwrap().clear();
    let full_acct = hs.full_account().await;
    p.set_homeserver_for_test(full_acct.hs.clone());

    data::sync(&p, &full_acct).await;
    data::sync(&p, &full_acct).await;

    let (_, tags) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    assert_eq!(tags["tags"].as_array().unwrap().len(), 1, "tag kept: {tags}");
    let (_, favs) = call(&http, &base, &key, Method::GET, "/v1/favourites", None).await;
    assert_eq!(favs["uris"].as_array().unwrap().len(), 1, "bookmark kept: {favs}");
    let (_, smart) = call(&http, &base, &key, Method::GET, "/v1/smart", None).await;
    assert_eq!(smart.as_array().unwrap().len(), 1, "smart kept: {smart}");
    let files = hs.store.files.lock().unwrap();
    assert!(files.contains_key(pm_appdata::paths::HOME_PATH));
    assert!(files.keys().any(|k| k.starts_with("/pub/social/v1/tags/")));
    assert!(files.keys().any(|k| k.starts_with("/priv/social/v1/bookmarks/")));
    srv.abort();
}

#[tokio::test]
async fn an_old_sign_in_follows_removals_and_a_lost_one_drops_nothing() {
    let hs = MockHomeserver::start().await;
    let old_caps = pm_pubky::homeserver::PHONE_CAPABILITIES
        .split(',')
        .filter(|c| !c.contains("home.json"))
        .collect::<Vec<_>>()
        .join(",");
    let old_acct = hs.account_with_caps("old-cookie", &old_caps).await;
    let full_acct = hs.full_account().await;

    let dir_a = tempfile::tempdir().unwrap();
    let p_a = open_phone(dir_a.path(), &hs.owner_z32());
    p_a.set_homeserver_for_test(old_acct.hs.clone());
    let k_a = p_a.key().to_string();
    let (addr_a, srv_a) = pm_offline::phone::serve(p_a.clone()).await.unwrap();
    let base_a = format!("http://{addr_a}");

    let dir_b = tempfile::tempdir().unwrap();
    let p_b = open_phone(dir_b.path(), &hs.owner_z32());
    p_b.set_homeserver_for_test(full_acct.hs.clone());
    let k_b = p_b.key().to_string();
    let (addr_b, srv_b) = pm_offline::phone::serve(p_b.clone()).await.unwrap();
    let base_b = format!("http://{addr_b}");

    let http = reqwest::Client::new();
    let s1 = "https://tidal.com/track/1821";
    let s2 = "https://tidal.com/track/1822";
    let bm = "https://tidal.com/track/1823";
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s1, "label": "gone" })),
    )
    .await;
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": s2, "label": "stay" })),
    )
    .await;
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/favourites",
        Some(json!({ "uri": bm })),
    )
    .await;
    data::sync(&p_a, &old_acct).await;

    // Another device removes `gone` via HTTP route and syncs.
    data::sync(&p_b, &full_acct).await;
    call(
        &http,
        &base_b,
        &k_b,
        Method::DELETE,
        &format!("/v1/tags?uri={s1}&label=gone"),
        None,
    )
    .await;
    data::sync(&p_b, &full_acct).await;

    // With 403 on home.json (and whole Bookmarks listing), A drops the tag removed elsewhere.
    data::sync(&p_a, &old_acct).await;
    let (_, tags1) = call(&http, &base_a, &k_a, Method::GET, "/v1/tags", None).await;
    let labels1: Vec<&str> = tags1["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(
        labels1,
        vec!["stay"],
        "with 403, tag removed elsewhere goes: {labels1:?}"
    );

    // Session lost (401 on /priv) and empty /pub tag listing: nothing goes.
    hs.store.sessions.lock().unwrap().remove("old-cookie");
    hs.store
        .files
        .lock()
        .unwrap()
        .retain(|k, _| !k.starts_with("/pub/social/v1/tags/"));
    data::sync(&p_a, &old_acct).await;

    let (_, tags2) = call(&http, &base_a, &k_a, Method::GET, "/v1/tags", None).await;
    let labels2: Vec<&str> = tags2["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(
        labels2,
        vec!["stay"],
        "with 401 on /priv and empty tag listing, nothing goes: {labels2:?}"
    );
    let (_, favs2) = call(&http, &base_a, &k_a, Method::GET, "/v1/favourites", None).await;
    assert_eq!(favs2["uris"].as_array().unwrap().len(), 1);

    srv_a.abort();
    srv_b.abort();
}

#[tokio::test]
async fn smart_collections_go_to_a_new_homeserver() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();

    let (st1, s1) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Keep Smart", "tags": ["dub"], "reach": "me" })),
    )
    .await;
    assert_eq!(st1, 201);
    let id1 = s1["id"].as_str().unwrap().to_string();
    data::sync(&p, &acct).await;

    // Part 1: new/emptied homeserver with NO prefs.json there.
    hs.store.files.lock().unwrap().clear();
    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;
    {
        let files = hs.store.files.lock().unwrap();
        let prefs: Value =
            serde_json::from_slice(files.get(pm_pubky::homeserver::PREFS_PATH).unwrap()).unwrap();
        let sc = prefs["smart_collections"].as_object().unwrap();
        assert!(
            sc.contains_key(&id1),
            "smart collection uploaded without prefs.json: {prefs}"
        );
    }

    // Part 2: new/emptied homeserver with a NEWER prefs.json that has no smart_collections.
    hs.store.files.lock().unwrap().clear();
    let newer_ms = (pm_pubky::ids::now_micros() / 1000) as u64 + 60_000;
    hs.store.files.lock().unwrap().insert(
        pm_pubky::homeserver::PREFS_PATH.to_string(),
        serde_json::to_vec(&json!({
            "version": 1,
            "updated_at": newer_ms,
            "quality": { "tidal": "high" }
        }))
        .unwrap(),
    );
    data::sync(&p, &acct).await;
    data::sync(&p, &acct).await;

    let files = hs.store.files.lock().unwrap();
    let prefs: Value = serde_json::from_slice(files.get(pm_pubky::homeserver::PREFS_PATH).unwrap()).unwrap();
    let sc = prefs["smart_collections"].as_object().unwrap();
    assert!(
        sc.contains_key(&id1),
        "smart collection uploaded with newer prefs.json lacking smart: {prefs}"
    );
    assert_eq!(prefs["quality"]["tidal"], "high");
    srv.abort();
}

#[tokio::test]
async fn a_removal_elsewhere_during_the_refill_stays() {
    let hs = MockHomeserver::start().await;
    let acct_a = hs
        .account_with_caps("a-cookie", pm_pubky::homeserver::PHONE_CAPABILITIES)
        .await;
    let dir_a = tempfile::tempdir().unwrap();
    let p_a = open_phone(dir_a.path(), &hs.owner_z32());
    p_a.set_homeserver_for_test(acct_a.hs.clone());
    let k_a = p_a.key().to_string();
    let (addr_a, srv_a) = pm_offline::phone::serve(p_a.clone()).await.unwrap();
    let base_a = format!("http://{addr_a}");

    let acct_b = hs
        .account_with_caps("b-cookie", pm_pubky::homeserver::PHONE_CAPABILITIES)
        .await;
    let dir_b = tempfile::tempdir().unwrap();
    let p_b = open_phone(dir_b.path(), &hs.owner_z32());
    p_b.set_homeserver_for_test(acct_b.hs.clone());
    let k_b = p_b.key().to_string();
    let (addr_b, srv_b) = pm_offline::phone::serve(p_b.clone()).await.unwrap();
    let base_b = format!("http://{addr_b}");

    let http = reqwest::Client::new();
    let full_song = "https://tidal.com/track/1841";
    let other_song = "https://tidal.com/track/1842";
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": full_song, "label": "stuck" })),
    )
    .await;
    call(
        &http,
        &base_a,
        &k_a,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": other_song, "label": "other" })),
    )
    .await;
    data::sync(&p_a, &acct_a).await;
    data::sync(&p_b, &acct_b).await;

    // Homeserver emptied; `stuck` tag answers 507 on write all the time.
    hs.store.files.lock().unwrap().clear();
    let stuck_id = pm_pubky::v1::music_tag(full_song, "stuck", 1).unwrap().1;
    *hs.store.fail_put_507_sub.lock().unwrap() = Some(stuck_id);

    // Pass 1 queues both tags and writes home.json; Pass 2 uploads `other` while `stuck` keeps failing 507.
    data::sync(&p_a, &acct_a).await;
    data::sync(&p_a, &acct_a).await;
    let other_id = pm_pubky::v1::music_tag(other_song, "other", 1).unwrap().1;
    let other_path = pm_pubky::tags_util::v1_tag_path(&other_id);
    assert!(
        hs.store.files.lock().unwrap().contains_key(&other_path),
        "other tag refilled while stuck tag gets 507"
    );

    // Another device removes `other` via HTTP route and syncs.
    call(
        &http,
        &base_b,
        &k_b,
        Method::DELETE,
        &format!("/v1/tags?uri={other_song}&label=other"),
        None,
    )
    .await;
    data::sync(&p_b, &acct_b).await;
    assert!(!hs.store.files.lock().unwrap().contains_key(&other_path));

    // Next two passes on A (with 507 still active): `other` stays gone on A and on homeserver.
    data::sync(&p_a, &acct_a).await;
    data::sync(&p_a, &acct_a).await;

    let (_, tags_a) = call(&http, &base_a, &k_a, Method::GET, "/v1/tags", None).await;
    let labels_a: Vec<&str> = tags_a["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert_eq!(
        labels_a,
        vec!["stuck"],
        "removed tag must not return across next two passes: {labels_a:?}"
    );
    assert!(
        !hs.store.files.lock().unwrap().contains_key(&other_path),
        "removed tag must not be re-uploaded to homeserver"
    );

    srv_a.abort();
    srv_b.abort();
}

#[tokio::test]
async fn phone_mode_follow_notifies_nexus_once() {
    use std::sync::Mutex as StdMutex;
    let hs = MockHomeserver::start().await;
    let acct = hs.full_account().await;
    let owner = acct.pubky.clone();

    let calls = Arc::new(StdMutex::new(Vec::<String>::new()));
    let notify = Arc::new(tokio::sync::Notify::new());
    let calls_c = calls.clone();
    let notify_c = notify.clone();
    let app = axum::Router::new().route(
        "/v0/ingest/{user}",
        axum::routing::put(move |axum::extract::Path(user): axum::extract::Path<String>| {
            let calls = calls_c.clone();
            let notify = notify_c.clone();
            async move {
                calls.lock().unwrap().push(user);
                notify.notify_waiters();
                StatusCode::OK
            }
        }),
    );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let p = open_phone(dir.path(), &owner);
    let notice = pm_pubky::NexusNotice::from_config(&pm_pubky::PmPubkyConfig {
        nexus_base: format!("http://127.0.0.1:{port}"),
        user_agent_contact: "Odeion app (test)".into(),
        ..Default::default()
    })
    .unwrap()
    .unwrap();
    p.set_nexus_notice(Some(notice));
    p.set_account(acct).await;

    let key = p.key().to_string();
    let (addr, srv) = pm_offline::phone::serve(p.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    let ben = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";

    let (st, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/profiles/{ben}/follow"),
        None,
    )
    .await;
    assert_eq!(st, 200);

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while calls.lock().unwrap().is_empty() {
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for phone mode nexus ingest");
        }
        tokio::select! {
            _ = notify.notified() => {}
            _ = tokio::time::sleep(std::time::Duration::from_millis(20)) => {}
        }
    }
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert_eq!(*calls.lock().unwrap(), vec![owner]);

    srv.abort();
}

/// Everything that means "tagged on Pubky" asks Pinakes for just that (`referenced=true`), as on the
/// node (`searches_by_tags_ask_only_for_what_people_tagged`).
#[tokio::test]
async fn phone_searches_by_tags_ask_only_for_what_people_tagged() {
    ensure_nexus_standin().await;
    let dir = tempfile::tempdir().unwrap();
    let p = open_phone(dir.path(), "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy");
    // (Home's rows need a service)
    let session = pm_sources::tidal::full::Session {
        access_token: "t".into(),
        expires_at: pm_sources::now_unix() + 3600,
        country: "CH".into(),
        user_id: Some("42".into()),
        ..Default::default()
    };
    let signed_in = pm_sources::tidal::full::ModeState {
        enabled: true,
        session: Some(session),
        ..Default::default()
    };
    let state = serde_json::to_string(&signed_in).unwrap();
    p.store()
        .put(pm_sources::tidal::full::STATE_KEY, Some(&state))
        .unwrap();
    let key = p.key().to_string();
    let (addr, srv) = pm_offline::phone::serve(p.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    // (a tag no other test asks for: the stand-in is shared)
    let everyone = json!({ "reach": "all", "tags": ["gqom"] });
    for (method, path, body, want) in [
        (
            Method::GET,
            "/v1/home/tag?labels=gqom&limit=5",
            None,
            "tags=gqom&match=all&facet=tags&collapse=group&referenced=true&limit=15",
        ),
        (
            Method::GET,
            "/v1/home/new?limit=7",
            None,
            "type=MusicRecording%2CMusicAlbum%2CMusicGroup&sort=recent&referenced=true&limit=21",
        ),
        (
            Method::GET,
            "/v1/discover/tag/gqom?limit=5",
            None,
            "tags=music%2Cgqom&match=all&referenced=true&limit=5",
        ),
        (
            Method::GET,
            "/v1/discover/co-tags?tags=gqom",
            None,
            "tags=music%2Cgqom&match=all&facet=tags&referenced=true&limit=20",
        ),
        (
            Method::POST,
            "/v1/smart/preview",
            Some(everyone),
            "tags=gqom&referenced=true&limit=100",
        ),
    ] {
        let (st, _) = call(&http, &base, &key, method, path, body).await;
        assert_eq!(st, 200, "{path}");
        let asked = SEARCHES.lock().unwrap().clone();
        assert!(
            asked.iter().any(|q| q == want),
            "{path}\nwant {want}\nasked {asked:#?}"
        );
    }
    srv.abort();
}

#[tokio::test]
async fn phone_sync_does_not_overwrite_non_object_prefs_or_smart_collections() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();

    // Create a local smart collection on phone before remote becomes unreadable/newer format.
    let (st1, _) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Keep Local", "tags": ["dub"], "reach": "me" })),
    )
    .await;
    assert_eq!(st1, 201);

    // Case 1: remote prefs.json is valid JSON but not an object (`[]`).
    let arr_bytes = serde_json::to_vec(&json!(["newer-format"])).unwrap();
    hs.store
        .files
        .lock()
        .unwrap()
        .insert(pm_pubky::homeserver::PREFS_PATH.to_string(), arr_bytes.clone());
    let rep1 = data::sync(&p, &acct).await;
    assert!(
        rep1.error.is_some(),
        "expected sync error for array prefs.json: {rep1:?}"
    );
    assert_eq!(
        hs.store
            .files
            .lock()
            .unwrap()
            .get(pm_pubky::homeserver::PREFS_PATH)
            .unwrap(),
        &arr_bytes,
        "array prefs.json must never be overwritten"
    );

    // Case 2: remote prefs.json is an object with non-object `smart_collections`.
    let non_obj_sc = serde_json::to_vec(&json!({
        "version": 2,
        "updated_at": 100,
        "smart_collections": ["v2-format"]
    }))
    .unwrap();
    hs.store
        .files
        .lock()
        .unwrap()
        .insert(pm_pubky::homeserver::PREFS_PATH.to_string(), non_obj_sc.clone());
    let rep2 = data::sync(&p, &acct).await;
    assert!(
        rep2.error.is_some(),
        "expected sync error for non-object smart_collections: {rep2:?}"
    );
    assert_eq!(
        hs.store
            .files
            .lock()
            .unwrap()
            .get(pm_pubky::homeserver::PREFS_PATH)
            .unwrap(),
        &non_obj_sc,
        "non-object smart_collections must never be overwritten"
    );

    srv.abort();
}

#[tokio::test]
async fn phone_your_tags_protects_non_collection_posts_and_private_collections() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();
    let other_key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    let now = pm_pubky::ids::now_micros();
    let social_post = format!(
        "pubky://{other_key}/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(now - 10_000)
    );
    let bookmarked_col = format!(
        "pubky://{other_key}/pub/social/v1/posts/{}",
        pm_pubky::ids::timestamp_id(now - 20_000)
    );
    let song = "https://tidal.com/track/1";

    // Create two collections: one public (synced) and one private.
    let (_, pub_made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Public", "uris": [song] })),
    )
    .await;
    let pub_id = pub_made["summary"]["id"].as_str().unwrap().to_string();
    call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{pub_id}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    data::sync(&p, &acct).await;
    let own_public_col = format!("pubky://{}/pub/social/v1/posts/{pub_id}", hs.owner_z32());

    let (_, priv_made) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Private", "uris": [song] })),
    )
    .await;
    let priv_id = priv_made["summary"]["id"].as_str().unwrap().to_string();
    let own_private_col = format!("pubky://{}/pub/social/v1/posts/{priv_id}", hs.owner_z32());

    // Also seed an ordinary non-collection public post on the homeserver, bookmark it, and tag it #dub.
    let plain_post_id = pm_pubky::ids::timestamp_id(now - 5_000);
    let edit_id = pm_pubky::ids::timestamp_id(now - 4_000);
    let plain_post = format!("pubky://{}/pub/social/v1/posts/{plain_post_id}", hs.owner_z32());
    hs.store.files.lock().unwrap().insert(
        format!("/pub/social/v1/posts/{plain_post_id}/{edit_id}"),
        br#"{"content":"ordinary social post"}"#.to_vec(),
    );

    // Bookmark the other person's collection, plain social post, and own private collection.
    for bm_u in [&bookmarked_col, &plain_post, &own_private_col] {
        let (st_bm, _) = call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/bookmarks",
            Some(json!({ "uri": bm_u })),
        )
        .await;
        assert_eq!(st_bm, 200);
    }

    // POST /v1/tags/bulk must not tag a private own collection even when bookmarked, while tagging valid URIs.
    let (st_bulk, bulk_res) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/bulk",
        Some(json!({ "uris": [own_private_col, song], "label": "dub" })),
    )
    .await;
    assert_eq!(st_bulk, 200);
    assert_eq!(bulk_res["tagged"], 1, "{bulk_res}");
    let (_, priv_tags) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/tags?uri={own_private_col}"),
        None,
    )
    .await;
    assert!(
        priv_tags["tags"].as_array().unwrap().is_empty(),
        "private collection must not be tagged via bulk: {priv_tags}"
    );

    // Tag own public collection, bookmarked collection, unbookmarked social post, and plain post with #dub.
    for uri in [&own_public_col, &bookmarked_col, &social_post, &plain_post] {
        let (st, _) = call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/tags",
            Some(json!({ "uri": uri, "label": "dub" })),
        )
        .await;
        assert_eq!(st, 200, "tag {uri}");
    }
    // Reading following discovers that plain_post is not a collection.
    let (st_fol, _) = call(&http, &base, &key, Method::GET, "/v1/shared/following", None).await;
    assert_eq!(st_fol, 200);
    let (st_deep, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": social_post, "label": "deep" })),
    )
    .await;
    assert_eq!(st_deep, 200);

    // GET /v1/tags marks non-collection social_post AND bookmarked own private collection as stays: true.
    let (st_list, list_res) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    assert_eq!(st_list, 200);
    let rows = list_res["tags"].as_array().unwrap();
    let stays_for = |u: &str, lbl: &str| {
        rows.iter()
            .find(|r| r["uri"] == u && r["label"] == lbl)
            .and_then(|r| r["stays"].as_bool())
    };
    assert_eq!(stays_for(song, "dub"), Some(false), "{rows:?}");
    assert_eq!(stays_for(&own_public_col, "dub"), Some(false), "{rows:?}");
    assert_eq!(stays_for(&bookmarked_col, "dub"), Some(false), "{rows:?}");
    assert_eq!(stays_for(&social_post, "dub"), Some(true), "{rows:?}");
    assert_eq!(stays_for(&plain_post, "dub"), Some(true), "{rows:?}");

    // Rename #dub -> #ambient renames the 3 bulk-editable items and keeps social_post and plain_post on #dub.
    let (st_ren, ren_res) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/rename",
        Some(json!({ "from": "dub", "to": "ambient" })),
    )
    .await;
    assert_eq!(st_ren, 200, "{ren_res}");
    assert_eq!(ren_res["updated"], 3, "{ren_res}");

    let (_, post_tags) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/tags?uri={social_post}"),
        None,
    )
    .await;
    let post_labels: Vec<&str> = post_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert!(
        post_labels.contains(&"dub"),
        "social_post keeps #dub: {post_tags}"
    );
    assert!(
        !post_labels.contains(&"ambient"),
        "social_post must not be renamed to #ambient: {post_tags}"
    );

    // Deleting #dub globally leaves social_post and plain_post untouched and reports removed: 0, kept: 2.
    let (st_del_kept, del_kept_res) =
        call(&http, &base, &key, Method::DELETE, "/v1/tags?label=dub", None).await;
    assert_eq!(st_del_kept, 200, "{del_kept_res}");
    assert_eq!(del_kept_res["removed"], 0, "{del_kept_res}");
    assert_eq!(del_kept_res["deleted"], 0, "{del_kept_res}");
    assert_eq!(del_kept_res["kept"], 2, "{del_kept_res}");

    // Tag social_post with #ambient directly too, then bulk-delete #ambient: 3 removed, 1 kept.
    let (st_pamb, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": social_post, "label": "ambient" })),
    )
    .await;
    assert_eq!(st_pamb, 200);
    let (st_del_amb, del_amb_res) =
        call(&http, &base, &key, Method::DELETE, "/v1/tags?label=ambient", None).await;
    assert_eq!(st_del_amb, 200, "{del_amb_res}");
    assert_eq!(del_amb_res["removed"], 3, "{del_amb_res}");
    assert_eq!(del_amb_res["deleted"], 3, "{del_amb_res}");
    assert_eq!(del_amb_res["kept"], 1, "{del_amb_res}");

    // Explicit target delete on social_post still removes its #dub tag.
    let (st_del_one, _) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/tags?uri={social_post}&label=dub"),
        None,
    )
    .await;
    assert_eq!(st_del_one, 200);

    // Explicit target delete on social_post for #deep also removes it.
    let (st_del_deep, _) = call(
        &http,
        &base,
        &key,
        Method::DELETE,
        &format!("/v1/tags?uri={social_post}&label=deep"),
        None,
    )
    .await;
    assert_eq!(st_del_deep, 200);

    // Merge #m1 and #m2 -> #m3 leaves non-collection social_post #m1/#m2 untouched while merging song.
    let song2 = "https://tidal.com/track/2";
    for (u, lbl) in [
        (song, "m1"),
        (song2, "m2"),
        (social_post.as_str(), "m1"),
        (social_post.as_str(), "m2"),
    ] {
        let (st, _) = call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/tags",
            Some(json!({ "uri": u, "label": lbl })),
        )
        .await;
        assert_eq!(st, 200);
    }
    let (st_merge, merge_res) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/merge",
        Some(json!({ "sources": ["m1", "m2"], "to": "m3" })),
    )
    .await;
    assert_eq!(st_merge, 200, "{merge_res}");
    assert_eq!(merge_res["updated"], 2, "{merge_res}");
    let (_, post_m_tags) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/tags?uri={social_post}"),
        None,
    )
    .await;
    let post_m_labels: Vec<&str> = post_m_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert!(
        post_m_labels.contains(&"m1") && post_m_labels.contains(&"m2") && !post_m_labels.contains(&"m3"),
        "merge must leave non-collection post tags untouched: {post_m_tags}"
    );

    srv.abort();
}

#[tokio::test]
async fn phone_collections_and_following_include_cached_service_covers() {
    let tidal_srv = axum::Router::new().route(
        "/tracks/{id}",
        axum::routing::get(
            |axum::extract::Path(id): axum::extract::Path<String>| async move {
                let n = id.parse::<u64>().unwrap_or(1);
                let cover = match n {
                    9555 => "11111111-2222-3333-4444-555555555555",
                    9556 => "22222222-2222-3333-4444-555555555555",
                    9557 => "33333333-2222-3333-4444-555555555555",
                    _ => "44444444-2222-3333-4444-555555555555",
                };
                axum::Json(json!({
                    "id": n,
                    "title": format!("Track {id}"),
                    "duration": 185,
                    "artists": [{ "id": 1, "name": "Cover Artist" }],
                    "album": {
                        "id": 100 + n,
                        "title": format!("Album {id}"),
                        "cover": cover,
                        "releaseDate": "2024-01-01"
                    }
                }))
            },
        ),
    );
    let t_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tidal_base = format!("http://{}", t_listener.local_addr().unwrap());
    let tidal_handle = tokio::spawn(async move { axum::serve(t_listener, tidal_srv).await.unwrap() });

    let hs = MockHomeserver::start().await;
    let acct = hs.full_account().await;
    let dir = tempfile::tempdir().unwrap();
    let music_dir = dir.path().join("music");
    std::fs::create_dir_all(music_dir.join("covers")).unwrap();
    std::fs::write(music_dir.join("covers/1.jpg"), b"fake-jpeg").unwrap();
    let local_uri = "https://musicbrainz.org/recording/aaaaaaaa-1111-4222-8333-444444444444";
    std::fs::write(
        music_dir.join("songs.json"),
        serde_json::to_vec(&json!([{
            "id": 1,
            "file": "local.flac",
            "title": "Local Dub",
            "artists": ["Local Artist"],
            "album": "Local Album",
            "container": "flac",
            "format": { "kind": "pcm", "rate_hz": 44100, "bits": 16, "channels": 2 },
            "bytes": 128,
            "cover": "1.jpg",
            "canonical": local_uri
        }]))
        .unwrap(),
    )
    .unwrap();

    let p = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: Some(hs.owner_z32()),
        tidal: pm_offline::phone::TidalConf {
            v1_base: tidal_base,
            ..Default::default()
        },
    })
    .unwrap();
    p.set_homeserver_for_test(acct.hs.clone());
    pm_sources::tidal::full::update(p.store().as_ref(), |st| {
        st.enabled = true;
        st.quality = "high".into();
        st.session = serde_json::from_value(json!({
            "access_token": "tok",
            "refresh_token": "rt",
            "expires_at": pm_sources::now_unix() + 3600,
            "country_code": "US"
        }))
        .unwrap();
    });

    let key = p.key().to_string();
    let (addr, srv) = pm_offline::phone::serve(p.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // Populate disk NameCache + IsrcCache for 9557 via /v1/discover/describe,
    // and in-memory service track cache for 9555 and 9556 via /v1/playlists/{id}/play-from.
    let (st_desc, _) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/discover/describe",
        Some(json!({ "uris": ["https://tidal.com/track/9557"] })),
    )
    .await;
    assert_eq!(st_desc, 200);

    let (st_create, created) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({
            "name": "Mixed Phone Mix",
            "uris": [
                local_uri,
                "https://tidal.com/track/9555",
                "https://tidal.com/track/9556",
                "https://tidal.com/track/9557"
            ]
        })),
    )
    .await;
    assert_eq!(st_create, 200, "{created}");
    let pid = created["summary"]["id"].as_str().unwrap().to_string();
    // 9557 was already cached via describe; local song has cover -> both appear on create!
    let c0: Vec<String> = created["summary"]["covers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert!(
        c0.iter()
            .any(|u| u.starts_with("/v1/library/albums/") && u.ends_with("/cover")),
        "expected local album cover in create response: {c0:?}"
    );
    assert!(
        c0.iter()
            .any(|u| u.contains("33333333/2222/3333/4444/555555555555")),
        "expected cached NameCache/IsrcCache cover for 9557 in create response: {c0:?}"
    );

    let (st_pf, _) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{pid}/play-from"),
        None,
    )
    .await;
    assert_eq!(st_pf, 200);

    let (st_get, detail) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/playlists/{pid}"),
        None,
    )
    .await;
    assert_eq!(st_get, 200, "{detail}");
    let detail_covers: Vec<String> = detail["summary"]["covers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        detail_covers.len(),
        4,
        "mixed collection should show 4 covers: {detail_covers:?}"
    );
    assert!(
        detail_covers
            .iter()
            .any(|u| u.contains("11111111/2222/3333/4444/555555555555"))
            && detail_covers
                .iter()
                .any(|u| u.contains("22222222/2222/3333/4444/555555555555")),
        "detail summary.covers missing cached TIDAL covers: {detail_covers:?}"
    );

    let (st_list, list) = call(&http, &base, &key, Method::GET, "/v1/playlists", None).await;
    assert_eq!(st_list, 200, "{list}");
    let list_covers: Vec<String> = list.as_array().unwrap()[0]["covers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        list_covers, detail_covers,
        "GET /v1/playlists summary covers must match detail mosaic: {list_covers:?}"
    );

    // Also test a pure-service collection (no local songs) and followed/shared collections.
    let (st_svc, svc_col) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({
            "name": "Service Only",
            "uris": ["https://tidal.com/track/9555", "https://tidal.com/track/9556"]
        })),
    )
    .await;
    assert_eq!(st_svc, 200, "{svc_col}");
    assert_eq!(
        svc_col["summary"]["covers"].as_array().unwrap().len(),
        2,
        "write response for service-only collection should carry cached covers: {svc_col}"
    );

    let ts = 1_792_556_100_000_000i64;
    let cid = pm_pubky::ids::timestamp_id(ts);
    let mut pl = pm_pubky::schemas::Playlist::new(
        "Shared Covers",
        None,
        None,
        vec![
            pm_pubky::schemas::PlaylistItem::new(
                &pm_model::MusicUri::parse("https://tidal.com/track/9555").unwrap(),
            ),
            pm_pubky::schemas::PlaylistItem::new(
                &pm_model::MusicUri::parse("https://tidal.com/track/9557").unwrap(),
            ),
        ],
    );
    pl.created_at = ts;
    pl.updated_at = ts;
    let obj = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
    let shared_path = format!("/pub/social/v1/posts/{cid}/{cid}.json");
    hs.store
        .files
        .lock()
        .unwrap()
        .insert(shared_path, serde_json::to_vec(&obj.to_json()).unwrap());
    let shared_link = format!("pubky://{}/pub/social/v1/posts/{cid}", hs.owner_z32());
    let (st_bm, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/bookmarks",
        Some(json!({ "uri": shared_link })),
    )
    .await;
    assert_eq!(st_bm, 200);

    let (st_fol, fol) = call(&http, &base, &key, Method::GET, "/v1/shared/following", None).await;
    assert_eq!(st_fol, 200, "{fol}");
    let fol_covers: Vec<String> = fol.as_array().unwrap()[0]["covers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        fol_covers.len(),
        2,
        "followed collection covers missing: {fol_covers:?}"
    );

    let (st_sh, sh_list) = call(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/shared/{}/playlists", hs.owner_z32()),
        None,
    )
    .await;
    assert_eq!(st_sh, 200, "{sh_list}");
    assert_eq!(
        sh_list.as_array().unwrap()[0]["covers"].as_array().unwrap().len(),
        2,
        "shared list covers missing: {sh_list}"
    );

    srv.abort();
    tidal_handle.abort();
}

#[tokio::test]
async fn phone_smart_pin_queues_homeserver_sync_except_suggested() {
    let (_dir, hs, acct, p1, base1, key1, srv1) = phone_env().await;
    let http = reqwest::Client::new();

    let (st1, sm_me) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Pinned Dub", "tags": ["dub"], "reach": "me" })),
    )
    .await;
    assert_eq!(st1, 201, "{sm_me}");
    let me_id = sm_me["id"].as_str().unwrap().to_string();

    let (st2, sm_sug) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Suggested Dub", "tags": ["dub"], "reach": "suggested" })),
    )
    .await;
    assert_eq!(st2, 201, "{sm_sug}");
    let sug_id = sm_sug["id"].as_str().unwrap().to_string();

    let rep0 = data::sync(&p1, &acct).await;
    assert!(rep0.error.is_none(), "{rep0:?}");
    let rep0b = data::sync(&p1, &acct).await;
    assert!(rep0b.error.is_none(), "{rep0b:?}");
    assert_eq!(rep0b.left, 0, "expected empty pending before pin: {rep0b:?}");

    let pin_me = "https://tidal.com/track/901";
    let (stp1, _) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        &format!("/v1/smart/{me_id}/pin"),
        Some(json!({ "uri": pin_me })),
    )
    .await;
    assert_eq!(stp1, 200);

    let pin_sug = "https://tidal.com/track/902";
    let (stp2, _) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        &format!("/v1/smart/{sug_id}/pin"),
        Some(json!({ "uri": pin_sug })),
    )
    .await;
    assert_eq!(stp2, 200);

    let snap: data::Local =
        serde_json::from_slice(&std::fs::read(p1.dir().join("data.json")).unwrap()).unwrap();
    assert!(
        snap.pending
            .iter()
            .any(|op| matches!(op, data::Pending::Smart { id: Some(x), .. } if x == &me_id)),
        "expected Pending::Smart queued for reach=me pin: {:?}",
        snap.pending
    );
    assert!(
        !snap
            .pending
            .iter()
            .any(|op| matches!(op, data::Pending::Smart { id: Some(x), .. } if x == &sug_id)),
        "reach=suggested pin must stay local-only: {:?}",
        snap.pending
    );

    let rep1 = data::sync(&p1, &acct).await;
    assert!(rep1.error.is_none(), "{rep1:?}");

    let dir2 = tempfile::tempdir().unwrap();
    let p2 = open_phone(dir2.path(), &hs.owner_z32());
    let key2 = p2.key().to_string();
    let (addr2, srv2) = pm_offline::phone::serve(p2.clone()).await.unwrap();
    let base2 = format!("http://{addr2}");
    let rep2 = data::sync(&p2, &acct).await;
    assert!(rep2.error.is_none(), "{rep2:?}");

    let (st_g2, got2) = call(
        &http,
        &base2,
        &key2,
        Method::GET,
        &format!("/v1/smart/{me_id}"),
        None,
    )
    .await;
    assert_eq!(st_g2, 200, "{got2}");
    assert_eq!(got2["pinned"], json!([pin_me]), "{got2}");

    // Pinning after another device wrote with an ahead clock must advance updated_at monotonically.
    let ahead_at = pm_pubky::ids::now_micros() + 120_000_000;
    let prefs_bytes = hs
        .store
        .files
        .lock()
        .unwrap()
        .get(pm_pubky::homeserver::PREFS_PATH)
        .unwrap()
        .clone();
    let mut prefs_json: Value = serde_json::from_slice(&prefs_bytes).unwrap();
    prefs_json["updated_at"] = json!((ahead_at / 1000) + 10);
    prefs_json["smart_collections"][&me_id]["updated_at"] = json!(ahead_at);
    hs.store.files.lock().unwrap().insert(
        pm_pubky::homeserver::PREFS_PATH.into(),
        serde_json::to_vec(&prefs_json).unwrap(),
    );
    let rep_ahead = data::sync(&p1, &acct).await;
    assert!(rep_ahead.error.is_none(), "{rep_ahead:?}");
    let pin_ahead = "https://tidal.com/track/903";
    let (st_ahead, pinned_ahead) = call(
        &http,
        &base1,
        &key1,
        Method::POST,
        &format!("/v1/smart/{me_id}/pin"),
        Some(json!({ "uri": pin_ahead })),
    )
    .await;
    assert_eq!(st_ahead, 200, "{pinned_ahead}");
    assert!(
        pinned_ahead["updated_at"].as_i64().unwrap() > ahead_at,
        "pin updated_at must advance past ahead remote clock: {pinned_ahead}"
    );
    let rep_ahead2 = data::sync(&p1, &acct).await;
    assert!(rep_ahead2.error.is_none(), "{rep_ahead2:?}");
    let (st_after_sync, got_after_sync) = call(
        &http,
        &base1,
        &key1,
        Method::GET,
        &format!("/v1/smart/{me_id}"),
        None,
    )
    .await;
    assert_eq!(st_after_sync, 200, "{got_after_sync}");
    assert_eq!(
        got_after_sync["pinned"],
        json!([pin_me, pin_ahead]),
        "{got_after_sync}"
    );

    srv1.abort();
    srv2.abort();
}

#[tokio::test]
async fn phone_collection_restore_keeps_order_pins_and_queues_single_save() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    let http = reqwest::Client::new();

    let u1 = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
    let u2 = "https://tidal.com/track/202";
    let u3 = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";

    let (st, created) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists",
        Some(json!({ "name": "Phone Restore", "uris": [u1, u2, u3] })),
    )
    .await;
    assert_eq!(st, 200, "{created}");
    let id = created["summary"]["id"].as_str().unwrap().to_string();

    let (st, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        &format!("/v1/playlists/{id}/visibility"),
        Some(json!({ "public": true })),
    )
    .await;
    assert_eq!(st, 200);

    // Remove idx 2 then idx 0
    assert_eq!(
        call(
            &http,
            &base,
            &key,
            Method::DELETE,
            &format!("/v1/playlists/{id}/items/2"),
            None
        )
        .await
        .0,
        200
    );
    assert_eq!(
        call(
            &http,
            &base,
            &key,
            Method::DELETE,
            &format!("/v1/playlists/{id}/items/0"),
            None
        )
        .await
        .0,
        200
    );

    let _ = data::write_pending(&p, &acct).await;
    hs.store.put_paths.lock().unwrap().clear();

    let pin_u3 = json!({ "service": "tidal", "uri": "https://tidal.com/track/303" });
    let body = json!({
        "op_id": "phone-op-1",
        "items": [
            { "index": 2, "uri": u3, "source": pin_u3, "after_copies": 0 },
            { "index": 0, "uri": u1, "after_copies": 0 }
        ]
    });
    let (st, res) = call(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{id}/items/restore"),
        Some(body.clone()),
    )
    .await;
    assert_eq!(st, 200, "{res}");
    assert_eq!(res["restored"], 2, "{res}");
    let uris: Vec<&str> = res["playlist"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| it["uri"].as_str().unwrap())
        .collect();
    assert_eq!(uris, vec![u1, u2, u3]);
    assert_eq!(res["playlist"]["items"][2]["source"], pin_u3);

    // One CollectionOp::Save queued and synced (1 priv + 1 pub PUT at /posts/{id}/)
    let rep = data::write_pending(&p, &acct).await;
    assert_eq!(rep.left, 0, "restore pending write must flush");
    let post_puts = hs
        .store
        .put_paths
        .lock()
        .unwrap()
        .iter()
        .filter(|path| path.contains(&format!("/posts/{id}/")) && !path.contains("visibility"))
        .count();
    assert!(
        post_puts <= 2,
        "restore must flush a single Save (at most 1 priv + 1 pub), saw {post_puts}"
    );

    // Repeat op_id returns cached result without duplicating
    let (st2, res2) = call(
        &http,
        &base,
        &key,
        Method::POST,
        &format!("/v1/playlists/{id}/items/restore"),
        Some(body),
    )
    .await;
    assert_eq!(st2, 200, "{res2}");
    assert_eq!(res2["playlist"]["items"].as_array().unwrap().len(), 3);

    srv.abort();
}

#[tokio::test]
async fn phone_following_skips_not_collection_posts_sorts_newest_and_sets_unchecked_header() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    p.set_homeserver_for_test(acct.hs.clone());
    let http = reqwest::Client::new();
    let owner_z32 = hs.owner_z32();

    // Two ordinary social posts with smaller timestamp IDs so they come first in BTreeMap bookmark iteration.
    let mut plain_ids = Vec::new();
    for i in 0..2_i64 {
        let pid = pm_pubky::ids::timestamp_id(1_790_000_000_000_000 + i * 1_000);
        let path = format!("/pub/social/v1/posts/{pid}/{pid}.json");
        hs.store
            .files
            .lock()
            .unwrap()
            .insert(path, br#"{"content":"plain social post"}"#.to_vec());
        plain_ids.push(pid);
    }

    // 51 valid public collection posts with non-monotonic edit timestamps (`Col 01` edited newest).
    let mut col_ids = Vec::new();
    let base_ts = 1_792_000_000_000_000_i64;
    for i in 0..51_i64 {
        let ts = base_ts + i * 1_000;
        let cid = pm_pubky::ids::timestamp_id(ts);
        let edit_ts = if i == 1 { base_ts + 999_999 } else { ts };
        let edit_id = pm_pubky::ids::timestamp_id(edit_ts);
        let mu = pm_model::MusicUri::parse(
            "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111",
        )
        .unwrap();
        let mut pl = pm_pubky::Playlist::new(
            format!("Col {i:02}"),
            None,
            None,
            vec![pm_pubky::PlaylistItem::new(&mu)],
        );
        pl.created_at = ts;
        pl.updated_at = edit_ts;
        let obj = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
        let shared_path = format!("/pub/social/v1/posts/{cid}/{edit_id}.json");
        hs.store
            .files
            .lock()
            .unwrap()
            .insert(shared_path, serde_json::to_vec(&obj.to_json()).unwrap());
        col_ids.push(cid);
    }

    // Pass 1: bookmark the two plain posts and the first collection so plain_ids are discovered as not_collection_posts.
    for pid in &plain_ids {
        let uri = format!("pubky://{owner_z32}/pub/social/v1/posts/{pid}");
        let (st_bm, _) = call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/bookmarks",
            Some(json!({ "uri": uri })),
        )
        .await;
        assert_eq!(st_bm, 200);
    }
    let col0_uri = format!("pubky://{owner_z32}/pub/social/v1/posts/{}", col_ids[0]);
    let (st_bm, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/bookmarks",
        Some(json!({ "uri": col0_uri })),
    )
    .await;
    assert_eq!(st_bm, 200);

    let resp1 = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp1.status(), 200);
    let rows1: Vec<Value> = resp1.json().await.unwrap();
    assert_eq!(rows1.len(), 1, "{rows1:?}");

    // Pass 2: known not_collection_posts must not be re-fetched on subsequent calls.
    hs.store.get_paths.lock().unwrap().clear();
    let resp1b = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp1b.status(), 200);
    let fetched = hs.store.get_paths.lock().unwrap().clone();
    for pid in &plain_ids {
        assert!(
            !fetched.iter().any(|path| path.contains(pid)),
            "known not_collection_post {pid} must not be fetched again: {fetched:?}"
        );
    }

    // Pass 3: bookmark the remaining 50 collections (51 collections + 2 known non-collections total).
    // Skipping not_collection_posts frees all 50 target slots for real collections, sorts newest
    // updated_at first, and reports x-unchecked-bookmarks: 1 for the 51st collection.
    for cid in &col_ids[1..] {
        let uri = format!("pubky://{owner_z32}/pub/social/v1/posts/{cid}");
        let (st_bm, _) = call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/bookmarks",
            Some(json!({ "uri": uri })),
        )
        .await;
        assert_eq!(st_bm, 200);
    }

    hs.store.get_paths.lock().unwrap().clear();
    let resp2 = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp2.status(), 200);
    let unchecked_hdr = resp2
        .headers()
        .get("x-unchecked-bookmarks")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let rows2: Vec<Value> = resp2.json().await.unwrap();
    let fetched2 = hs.store.get_paths.lock().unwrap().clone();
    for pid in &plain_ids {
        assert!(
            !fetched2.iter().any(|path| path.contains(pid)),
            "known not_collection_post {pid} must not be fetched again: {fetched2:?}"
        );
    }
    assert_eq!(
        unchecked_hdr.as_deref(),
        Some("1"),
        "51 valid collections after skipping 2 non-collection posts must leave 1 unchecked"
    );
    assert_eq!(
        rows2.len(),
        50,
        "all 50 real collections fit once non-collections are skipped"
    );
    assert_eq!(
        rows2[0]["id"].as_str(),
        Some(col_ids[1].as_str()),
        "newest updated_at collection must sort first: {:?}",
        rows2.iter().take(3).collect::<Vec<_>>()
    );

    // Unbookmark the 51st collection: now 50 valid candidates remain (+ 2 known non-collections),
    // so x-unchecked-bookmarks must be absent.
    let col50_uri = format!("pubky://{owner_z32}/pub/social/v1/posts/{}", col_ids[50]);
    let del_resp = http
        .delete(format!("{base}/v1/bookmarks"))
        .bearer_auth(&key)
        .query(&[("uri", col50_uri.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), 200);
    let resp3 = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp3.status(), 200);
    assert!(
        resp3.headers().get("x-unchecked-bookmarks").is_none(),
        "no unchecked header when <= 50 valid candidates remain: {:?}",
        resp3.headers()
    );
    let rows3: Vec<Value> = resp3.json().await.unwrap();
    assert_eq!(rows3.len(), 50);

    srv.abort();
}

#[tokio::test]
async fn phone_following_rediscovers_post_edited_into_collection_on_rebookmark() {
    let (_dir, hs, acct, p, base, key, srv) = phone_env().await;
    p.set_homeserver_for_test(acct.hs.clone());
    let http = reqwest::Client::new();
    let owner_z32 = hs.owner_z32();

    let pid = pm_pubky::ids::timestamp_id(1_790_100_000_000_000);
    let plain_path = format!("/pub/social/v1/posts/{pid}/{pid}.json");
    hs.store
        .files
        .lock()
        .unwrap()
        .insert(plain_path.clone(), br#"{"content":"ordinary post"}"#.to_vec());

    let uri = format!("pubky://{owner_z32}/pub/social/v1/posts/{pid}");
    let (st, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/bookmarks",
        Some(json!({ "uri": uri })),
    )
    .await;
    assert_eq!(st, 200);

    // Initial Following read caches `pid` as not a collection.
    let resp1: Vec<Value> = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(resp1.is_empty(), "{resp1:?}");

    // Author edits the same post into a valid music collection.
    let edit_id = pm_pubky::ids::timestamp_id(1_790_100_500_000_000);
    let mu =
        pm_model::MusicUri::parse("https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111")
            .unwrap();
    let pl = pm_pubky::Playlist::new(
        "Edited Into Collection",
        None,
        None,
        vec![pm_pubky::PlaylistItem::new(&mu)],
    );
    let obj = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
    {
        let mut files = hs.store.files.lock().unwrap();
        files.remove(&plain_path);
        files.insert(
            format!("/pub/social/v1/posts/{pid}/{edit_id}.json"),
            serde_json::to_vec(&obj.to_json()).unwrap(),
        );
    }

    // Re-bookmarking clears the negative cache entry so Following rediscovers the collection.
    let del_resp = http
        .delete(format!("{base}/v1/bookmarks"))
        .bearer_auth(&key)
        .query(&[("uri", uri.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), 200);
    let (st, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/bookmarks",
        Some(json!({ "uri": uri })),
    )
    .await;
    assert_eq!(st, 200);

    let resp2: Vec<Value> = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        resp2.len(),
        1,
        "re-bookmarking must rediscover edited collection: {resp2:?}"
    );
    assert_eq!(resp2[0]["name"].as_str(), Some("Edited Into Collection"));

    srv.abort();
}

#[tokio::test]
async fn phone_following_revalidates_expired_and_legacy_not_collection_posts() {
    let (dir, hs, acct, p, base, key, srv) = phone_env().await;
    p.set_homeserver_for_test(acct.hs.clone());
    let http = reqwest::Client::new();
    let owner_z32 = hs.owner_z32();

    let mut pids = Vec::new();
    let mut uris = Vec::new();
    let mut plain_paths = Vec::new();
    for i in 0..3_i64 {
        let pid = pm_pubky::ids::timestamp_id(1_790_200_000_000_000 + i * 1_000);
        let path = format!("/pub/social/v1/posts/{pid}/{pid}.json");
        hs.store
            .files
            .lock()
            .unwrap()
            .insert(path.clone(), br#"{"content":"ordinary post"}"#.to_vec());
        let uri = format!("pubky://{owner_z32}/pub/social/v1/posts/{pid}");
        let (st, _) = call(
            &http,
            &base,
            &key,
            Method::PUT,
            "/v1/bookmarks",
            Some(json!({ "uri": uri })),
        )
        .await;
        assert_eq!(st, 200);
        pids.push(pid);
        uris.push(uri);
        plain_paths.push(path);
    }

    // Seed negative cache entries for all 3 posts.
    let resp1: Vec<Value> = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(resp1.is_empty(), "{resp1:?}");

    // Replace posts 0 and 1 with valid collections; post 2 stays an ordinary post.
    let mu =
        pm_model::MusicUri::parse("https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111")
            .unwrap();
    for (idx, title) in [
        (0usize, "Expired TTL Collection"),
        (1usize, "Legacy Upgrade Collection"),
    ] {
        let pid = &pids[idx];
        let edit_id = pm_pubky::ids::timestamp_id(1_790_200_500_000_000 + idx as i64 * 1_000);
        let pl = pm_pubky::Playlist::new(title, None, None, vec![pm_pubky::PlaylistItem::new(&mu)]);
        let obj = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
        let mut files = hs.store.files.lock().unwrap();
        files.remove(&plain_paths[idx]);
        files.insert(
            format!("/pub/social/v1/posts/{pid}/{edit_id}.json"),
            serde_json::to_vec(&obj.to_json()).unwrap(),
        );
    }

    // Simulate: post 0 TTL expired (until=1), post 1 pre-upgrade entry (no TTL recorded),
    // post 2 still has a fresh TTL.
    let data_path = dir.path().join("data.json");
    let mut local: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
    {
        let map = local["not_collection_post_until"].as_object_mut().unwrap();
        assert!(map.contains_key(&uris[2]), "{local}");
        map.insert(uris[0].clone(), json!(1));
        map.remove(&uris[1]);
    }
    std::fs::write(&data_path, serde_json::to_vec(&local).unwrap()).unwrap();

    hs.store.get_paths.lock().unwrap().clear();
    let resp2: Vec<Value> = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let fetched = hs.store.get_paths.lock().unwrap().clone();
    assert!(
        !fetched.iter().any(|path| path.contains(&pids[2])),
        "unexpired post 2 must stay skipped: {fetched:?}"
    );
    let names: Vec<&str> = resp2.iter().filter_map(|r| r["name"].as_str()).collect();
    assert_eq!(
        resp2.len(),
        2,
        "expired + legacy posts must revalidate: {resp2:?}"
    );
    assert!(names.contains(&"Expired TTL Collection"), "{names:?}");
    assert!(names.contains(&"Legacy Upgrade Collection"), "{names:?}");

    let after: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
    let after_set = after["not_collection_posts"].as_array().unwrap();
    assert!(!after_set.iter().any(|v| v.as_str() == Some(&uris[0])), "{after}");
    assert!(!after_set.iter().any(|v| v.as_str() == Some(&uris[1])), "{after}");
    assert!(after_set.iter().any(|v| v.as_str() == Some(&uris[2])), "{after}");
    let after_until = after["not_collection_post_until"].as_object().unwrap();
    assert!(!after_until.contains_key(&uris[0]), "{after}");
    assert!(!after_until.contains_key(&uris[1]), "{after}");
    assert!(after_until.contains_key(&uris[2]), "{after}");

    srv.abort();
}

#[tokio::test]
async fn phone_rename_merge_legacy_hash_on_non_collection_leaves_normalized_editable_untouched() {
    let (dir, hs, acct, p, base, key, srv) = phone_env().await;
    p.set_homeserver_for_test(acct.hs.clone());
    let http = reqwest::Client::new();
    let other_z32 = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";
    let editable_uri = "https://tidal.com/track/777111";
    let pid = pm_pubky::ids::timestamp_id(1_790_000_000_000_000);
    let stays_post = format!("pubky://{other_z32}/pub/social/v1/posts/{pid}");

    // Put the normalized editable tag via the API, and insert the legacy `#chill` on a non-collection post on the homeserver.
    let (st_put, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": editable_uri, "label": "chill" })),
    )
    .await;
    assert_eq!(st_put, 200);
    // Bookmark stays_post while pulling `#chill` from homeserver, then unbookmark so it becomes `stays: true`.
    let (st_bm, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/bookmarks",
        Some(json!({ "uri": stays_post })),
    )
    .await;
    assert_eq!(st_bm, 200);
    let (legacy_tag, _, legacy_path) = pm_pubky::v1::music_tag(&stays_post, "#chill", 1).unwrap();
    hs.store
        .files
        .lock()
        .unwrap()
        .insert(legacy_path, serde_json::to_vec(&legacy_tag).unwrap());
    let rep = data::sync(&p, &acct).await;
    assert!(rep.error.is_none(), "{:?}", rep.error);
    let del_bm = http
        .delete(format!("{base}/v1/bookmarks"))
        .bearer_auth(&key)
        .query(&[("uri", stays_post.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(del_bm.status(), 200);
    let _ = &dir;

    let (st_ren, ren) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/rename",
        Some(json!({ "from": "#chill", "to": "ambient" })),
    )
    .await;
    assert_eq!(st_ren, 200, "{ren}");
    assert_eq!(ren["updated"], 0, "{ren}");
    assert_eq!(ren["added"], 0, "{ren}");
    assert_eq!(ren["removed"], 0, "{ren}");

    let (st_merge, merge) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/merge",
        Some(json!({ "sources": ["#chill"], "to": "ambient" })),
    )
    .await;
    assert_eq!(st_merge, 200, "{merge}");
    assert_eq!(merge["updated"], 0, "{merge}");
    assert_eq!(merge["added"], 0, "{merge}");
    assert_eq!(merge["removed"], 0, "{merge}");

    let (_, listed) = call(&http, &base, &key, Method::GET, "/v1/tags", None).await;
    let labels: Vec<(&str, &str)> = listed["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["uri"].as_str().unwrap(), t["label"].as_str().unwrap()))
        .collect();
    assert!(labels.contains(&(editable_uri, "chill")), "{listed}");
    assert!(labels.contains(&(stays_post.as_str(), "#chill")), "{listed}");

    // Read-only legacy `/pub/pubky.app/tags/...` `#rolegacy` beside editable `rolegacy` also leaves `rolegacy` untouched.
    let editable_ro_uri = "https://tidal.com/track/777222";
    let (st_put2, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": editable_ro_uri, "label": "rolegacy" })),
    )
    .await;
    assert_eq!(st_put2, 200);
    hs.store.files.lock().unwrap().insert(
        "/pub/pubky.app/tags/LEGACY0000002".into(),
        serde_json::to_vec(&json!({
            "uri": "https://tidal.com/track/777333",
            "label": "#rolegacy",
            "created_at": 2
        }))
        .unwrap(),
    );
    let rep_ro = data::sync(&p, &acct).await;
    assert!(rep_ro.error.is_none(), "{:?}", rep_ro.error);

    let (st_ro_ren, ro_ren) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/rename",
        Some(json!({ "from": "#rolegacy", "to": "ambient" })),
    )
    .await;
    assert_eq!(st_ro_ren, 200, "{ro_ren}");
    assert_eq!(ro_ren["updated"], 0, "{ro_ren}");
    assert_eq!(ro_ren["added"], 0, "{ro_ren}");
    assert_eq!(ro_ren["removed"], 0, "{ro_ren}");

    let (st_ro_merge, ro_merge) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/tags/merge",
        Some(json!({ "sources": ["#rolegacy"], "to": "ambient" })),
    )
    .await;
    assert_eq!(st_ro_merge, 200, "{ro_merge}");
    assert_eq!(ro_merge["updated"], 0, "{ro_merge}");
    assert_eq!(ro_merge["added"], 0, "{ro_merge}");
    assert_eq!(ro_merge["removed"], 0, "{ro_merge}");

    srv.abort();
}

#[tokio::test]
async fn phone_following_checks_newest_bookmarks_first_when_over_limit() {
    let (dir, hs, acct, p, base, key, srv) = phone_env().await;
    p.set_homeserver_for_test(acct.hs.clone());
    let http = reqwest::Client::new();
    let owner_z32 = hs.owner_z32();

    let mu =
        pm_model::MusicUri::parse("https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111")
            .unwrap();
    let mut uris = Vec::new();
    let base_ts = 1_792_100_000_000_000_i64;
    for i in 0..51_i64 {
        let ts = base_ts + i * 1_000;
        let cid = pm_pubky::ids::timestamp_id(ts);
        let mut pl = pm_pubky::Playlist::new(
            format!("Bookmarked {i:02}"),
            None,
            None,
            vec![pm_pubky::PlaylistItem::new(&mu)],
        );
        pl.created_at = ts;
        pl.updated_at = ts;
        let obj = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Playlist(pl)).unwrap();
        let shared_path = format!("/pub/social/v1/posts/{cid}/{cid}.json");
        hs.store
            .files
            .lock()
            .unwrap()
            .insert(shared_path, serde_json::to_vec(&obj.to_json()).unwrap());
        uris.push((
            cid.clone(),
            format!("pubky://{owner_z32}/pub/social/v1/posts/{cid}"),
        ));
    }

    // Seed one bookmark to create data.json, then populate 50 older bookmarks (at = 1..50)
    // and 1 newest bookmark whose URI sorts LAST lexicographically (at = 5000).
    let (st_seed, _) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/bookmarks",
        Some(json!({ "uri": uris[0].1 })),
    )
    .await;
    assert_eq!(st_seed, 200);
    let data_path = dir.path().join("data.json");
    let mut local: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
    {
        let bms = local["bookmarks"].as_object_mut().unwrap();
        bms.clear();
        for (i, (_, uri)) in uris.iter().enumerate() {
            let at = if i == 50 { 5_000 } else { (i + 1) as i64 };
            bms.insert(uri.clone(), json!(at));
        }
    }
    std::fs::write(&data_path, serde_json::to_vec(&local).unwrap()).unwrap();

    let resp = http
        .get(format!("{base}/v1/shared/following"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let unchecked = resp
        .headers()
        .get("x-unchecked-bookmarks")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let rows: Vec<Value> = resp.json().await.unwrap();
    assert_eq!(unchecked.as_deref(), Some("1"));
    assert_eq!(rows.len(), 50);
    let names: Vec<&str> = rows.iter().filter_map(|r| r["name"].as_str()).collect();
    assert!(
        names.contains(&"Bookmarked 50"),
        "newest bookmarked collection (sorted last lexicographically) must be checked ahead of oldest bookmark: {names:?}"
    );
    assert!(
        !names.contains(&"Bookmarked 00"),
        "oldest bookmarked collection should be the 1 unchecked entry: {names:?}"
    );

    srv.abort();
}
