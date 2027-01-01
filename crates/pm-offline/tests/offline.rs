//! A device syncing with a stand-in node, then playing offline from its local server.

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use pm_offline::{Event, Keep, Node, Store, SyncOptions};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Seen {
    plays: Vec<Value>,
    hearts_off: Vec<String>,
    /// Hearts set (`PUT /v1/favourites` bodies).
    hearts_on: Vec<Value>,
    ranges: Vec<(i64, Option<String>)>,
    manifests: Vec<Value>,
    devices: Vec<Value>,
    /// The node's id in `/v1/info` ("n1" when empty).
    node_id: String,
    /// Added to the first byte a 206 says it starts at (a node that answers another range).
    range_shift: usize,
    /// What `/v1/playlists/{id}` answers instead of the playlist.
    playlist_status: Option<u16>,
    /// A song the node takes long to answer for (a slow transcode).
    slow: Option<i64>,
    /// A stale manifest or an unknown-length file response.
    manifest_bytes: Option<u64>,
    chunked: bool,
    /// Who asks: someone with music access, not the node's owner.
    listener: bool,
}

type Fake = Arc<Mutex<Seen>>;

fn song(id: i64) -> Vec<u8> {
    format!("song-{id}-").repeat(100).into_bytes()
}

/// Album 7 holds songs 1 and 2.
fn kept_by(keep: &Value) -> Vec<i64> {
    let mut ids: Vec<i64> = keep["tracks"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    if keep["albums"].as_array().is_some_and(|a| a.contains(&json!(7))) {
        ids.extend([1, 2]);
    }
    ids.sort();
    ids.dedup();
    ids
}

async fn manifest(State(f): State<Fake>, Json(b): Json<Value>) -> Json<Value> {
    f.lock().unwrap().manifests.push(b.clone());
    let manifest_bytes = f.lock().unwrap().manifest_bytes;
    let kept = kept_by(&b["keep"]);
    let have: Vec<i64> = b["have"]
        .as_array()
        .map(|a| a.iter().filter_map(|h| h["track_id"].as_i64()).collect())
        .unwrap_or_default();
    let wanted: Vec<Value> = kept
        .iter()
        .filter(|i| !have.contains(i))
        .map(|i| json!({"track_id": i, "title": format!("Song {i}"), "bytes": manifest_bytes.unwrap_or(song(*i).len() as u64)}))
        .collect();
    let unkept: Vec<i64> = have.iter().copied().filter(|i| !kept.contains(i)).collect();
    Json(json!({"wanted": wanted, "unkept": unkept}))
}

async fn track(Path(id): Path<i64>) -> Response {
    if id != 1 && id != 2 {
        return (StatusCode::NOT_FOUND, Json(json!({"error": "no such track"}))).into_response();
    }
    Json(json!({
        "id": id, "title": format!("Song {id}"), "track_no": id, "disc_no": 1, "duration_ms": 1000,
        "artists": [{"id": 3, "name": "Artist"}],
        "album": {"id": 7, "title": "Album"},
        "file": {"path": format!("/srv/Owner's music/0{id}.flac"), "container": "flac", "size_bytes": song(id).len()}
    }))
    .into_response()
}

async fn download(State(f): State<Fake>, Path(id): Path<i64>, h: HeaderMap) -> Response {
    let range = h
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let slow = {
        let mut s = f.lock().unwrap();
        s.ranges.push((id, range.clone()));
        s.slow == Some(id)
    };
    if slow {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
    let body = song(id);
    let etag = format!("\"e{id}\"");
    let if_range_ok = h.get(header::IF_RANGE).and_then(|v| v.to_str().ok()) == Some(etag.as_str());
    if let (Some(r), true) = (range, if_range_ok) {
        let from: usize = r
            .trim_start_matches("bytes=")
            .trim_end_matches('-')
            .parse()
            .unwrap();
        let said = from + f.lock().unwrap().range_shift;
        let len = body.len();
        return (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::ETAG, etag),
                (header::CONTENT_RANGE, format!("bytes {said}-{}/{len}", len - 1)),
            ],
            body[from..].to_vec(),
        )
            .into_response();
    }
    if f.lock().unwrap().chunked {
        let (mut writer, reader) = tokio::io::duplex(200);
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let _ = writer.write_all(&body).await;
        });
        return (
            [(header::ETAG, etag)],
            axum::body::Body::from_stream(tokio_util::io::ReaderStream::with_capacity(reader, 200)),
        )
            .into_response();
    }
    ([(header::ETAG, etag)], body).into_response()
}

async fn history(State(f): State<Fake>, Json(b): Json<Value>) -> Response {
    if f.lock().unwrap().listener {
        return (StatusCode::FORBIDDEN, Json(json!({"error": "the owner's"}))).into_response();
    }
    if b["track_id"] == 555 {
        return (StatusCode::NOT_FOUND, Json(json!({"error": "track 555"}))).into_response();
    }
    f.lock().unwrap().plays.push(b);
    Json(json!({"plays": []})).into_response()
}

fn fake_node(f: Fake) -> Router {
    Router::new()
        .route(
            "/",
            get(|| async { ([(header::CONTENT_TYPE, "text/html")], "<html>the web UI</html>") }),
        )
        .route("/app.js", get(|| async { "console.log('app')" }))
        .route(
            "/v1/info",
            get(|State(f): State<Fake>| async move {
                let id = match f.lock().unwrap().node_id.as_str() {
                    "" => "n1".to_string(),
                    id => id.to_string(),
                };
                Json(json!({"id": id, "name": "Home", "version": "0.1.0"}))
            }),
        )
        .route(
            "/v1/me",
            get(|State(f): State<Fake>| async move {
                Json(if f.lock().unwrap().listener {
                    json!({"role": "listener", "zones": [], "can": ["session", "library", "collections", "own"]})
                } else {
                    json!({"role": "owner", "zones": []})
                })
            }),
        )
        .route(
            "/v1/devices/{id}",
            put(|State(f): State<Fake>, Json(b): Json<Value>| async move {
                f.lock().unwrap().devices.push(b);
                Json(json!({}))
            }),
        )
        .route("/v1/devices/{id}/downloads", put(manifest))
        .route("/v1/library/tracks/{id}", get(track))
        .route("/v1/library/tracks/{id}/download", get(download))
        .route(
            "/v1/library/albums/{id}/cover",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "image/png")],
                    vec![0x89u8, b'P', b'N', b'G'],
                )
            }),
        )
        .route(
            "/v1/playlists/{id}",
            get(|State(f): State<Fake>, Path(id): Path<String>| async move {
                if let Some(code) = f.lock().unwrap().playlist_status {
                    let code = StatusCode::from_u16(code).unwrap();
                    return (code, Json(json!({"error": "no"}))).into_response();
                }
                Json(json!({"summary": {"id": id, "name": "Mix"}, "tracks": [{"id": 2}, {"id": 99}]}))
                    .into_response()
            }),
        )
        .route(
            "/v1/favourites",
            get(|| async {
                Json(json!({"tracks": [{"id": 1}], "albums": [], "artists": [], "other": [], "uris": []}))
            })
            // A listener's homeserver that will never take song 777: the node answers 422
            .put(|State(f): State<Fake>, Json(b): Json<Value>| async move {
                if b["track_id"] == 777 {
                    return (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Json(json!({"error": "never taken"})),
                    )
                        .into_response();
                }
                f.lock().unwrap().hearts_on.push(b);
                Json(json!({"favourite": true})).into_response()
            })
            .delete(|State(f): State<Fake>, uri: axum::http::Uri| async move {
                f.lock()
                    .unwrap()
                    .hearts_off
                    .push(uri.query().unwrap_or_default().to_string());
                Json(json!({"favourite": false}))
            }),
        )
        .route("/v1/library/history", axum::routing::post(history))
        .with_state(f)
}

async fn start_node(f: Fake) -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, fake_node(f)).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn a_device_syncs_then_plays_offline() {
    let seen: Fake = Arc::default();
    let base = start_node(seen.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(dir.path()).unwrap());
    store
        .set_keep(Keep {
            albums: vec![7],
            playlists: vec!["p1".into()],
            favourites: true,
            ..Default::default()
        })
        .unwrap();
    // A download of song 2 that stopped after 300 bytes
    std::fs::write(dir.path().join("files/2.flac.part"), &song(2)[..300]).unwrap();
    std::fs::write(dir.path().join("files/2.flac.etag"), "\"e2\"").unwrap();
    // Done offline before this sync
    store.push(Event::Play { track_id: 1, at: 100 }).unwrap();
    store
        .push(Event::Play {
            track_id: 555,
            at: 101,
        })
        .unwrap();
    store
        .push(Event::Favourite {
            track_id: 1,
            on: false,
            at: 102,
        })
        .unwrap();

    let node = Node::new(&base, "tok").unwrap();
    let opts = SyncOptions {
        name: "Pixel 8".into(),
        kind: "android".into(),
        ..Default::default()
    };
    let r = pm_offline::sync(&store, &node, &opts).await.unwrap();
    assert_eq!(r.sent, 3, "two sent, one refused for good (an unknown song)");
    assert_eq!(r.downloaded, [1, 2]);
    assert!(r.failed.is_empty(), "{:?}", r.failed);

    // The files, whole; song 2 resumed from byte 300
    assert_eq!(std::fs::read(dir.path().join("files/1.flac")).unwrap(), song(1));
    assert_eq!(std::fs::read(dir.path().join("files/2.flac")).unwrap(), song(2));
    {
        let s = seen.lock().unwrap();
        assert!(
            s.ranges.contains(&(2, Some("bytes=300-".into()))),
            "{:?}",
            s.ranges
        );
        assert!(s.ranges.contains(&(1, None)));
        assert_eq!(
            s.plays,
            [json!({"track_id": 1, "zone": "offline", "played_at": 100})]
        );
        assert_eq!(s.hearts_off, ["track_id=1&at=102"], "with the time of the change");
        assert_eq!(s.devices, [json!({"name": "Pixel 8", "kind": "android"})]);
        let last = s.manifests.last().unwrap();
        assert_eq!(
            last["have"].as_array().unwrap().len(),
            2,
            "the node hears what the device has"
        );
        assert_eq!(last["keep"]["albums"], json!([7]));
    }
    assert!(store.queued().is_empty());
    let ix = store.index();
    assert_eq!(
        ix.tracks[&1].track["file"]["path"], "01.flac",
        "no owner's folders on the device"
    );
    assert_eq!(ix.covers[&7], "7.png");
    assert!(ix.playlists.contains_key("p1"));
    assert!(ix.favourite_changes.is_empty());
    assert!(ix.synced_at.is_some());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("ui/index.html")).unwrap(),
        "<html>the web UI</html>"
    );

    // Offline: the local server
    let served = pm_offline::server::serve(store.clone()).await.unwrap();
    let (local, key) = (format!("http://{}", served.addr), served.key.clone());
    let http = reqwest::Client::new();
    let info: Value = http
        .get(format!("{local}/v1/info"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["offline"], true);
    assert_eq!(info["name"], "Home");
    assert_eq!(info["library"]["tracks"], 2);
    let off: Value = http
        .get(format!("{local}/v1/offline"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(off["albums"][0]["track_ids"], json!([1, 2]));
    assert_eq!(off["albums"][0]["cover"], true);
    assert_eq!(off["playlists"][0]["name"], "Mix");
    assert_eq!(
        off["playlists"][0]["track_ids"],
        json!([2]),
        "only what the device has"
    );
    assert_eq!(off["favourites"]["track_ids"], json!([1]));
    let part = http
        .get(format!("{local}/v1/library/tracks/2/file?token={key}"))
        .header(header::RANGE, "bytes=0-9")
        .send()
        .await
        .unwrap();
    assert_eq!(part.status(), 206);
    assert_eq!(
        part.headers()[header::CONTENT_RANGE],
        format!("bytes 0-9/{}", song(2).len())
    );
    assert_eq!(part.bytes().await.unwrap().as_ref(), &song(2)[..10]);
    let played = http
        .post(format!("{local}/v1/library/history"))
        .bearer_auth(&key)
        .json(&json!({"track_id": 2, "zone": "browser"}))
        .send()
        .await
        .unwrap();
    assert_eq!(played.status(), 200);
    let hearted = http
        .put(format!("{local}/v1/favourites"))
        .bearer_auth(&key)
        .json(&json!({"track_id": 2}))
        .send()
        .await
        .unwrap();
    assert_eq!(hearted.status(), 200);
    assert!(store.index().is_favourite(2));
    assert_eq!(store.queued().len(), 2);
    let page = http.get(format!("{local}/albums")).send().await.unwrap();
    assert_eq!(
        page.text().await.unwrap(),
        "<html>the web UI</html>",
        "the UI's routes get the page"
    );
    let away = http
        .post(format!("{local}/v1/zones/z/queue"))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(away.status(), 503);

    // Back online, keeping only song 1: song 2 goes, and the queue is sent
    store
        .set_keep(Keep {
            tracks: vec![1],
            ..Default::default()
        })
        .unwrap();
    let r = pm_offline::sync(&store, &node, &opts).await.unwrap();
    assert_eq!(r.sent, 2);
    assert_eq!(r.removed, [2]);
    assert!(!dir.path().join("files/2.flac").exists());
    assert_eq!(seen.lock().unwrap().plays.len(), 2);
    assert_eq!(store.index().favourites, None, "favourites no longer kept");
}

#[tokio::test]
async fn an_unreachable_node_keeps_the_queue() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store.push(Event::Play { track_id: 1, at: 1 }).unwrap();
    // Nothing listens there
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    drop(l);
    let node = Node::new(&base, "tok").unwrap();
    let opts = SyncOptions {
        name: "Laptop".into(),
        kind: "desktop".into(),
        ..Default::default()
    };
    assert!(matches!(
        pm_offline::sync(&store, &node, &opts).await,
        Err(pm_offline::SyncError::Unreachable(_))
    ));
    assert_eq!(store.queued().len(), 1);
}

#[tokio::test]
async fn a_change_the_node_refuses_for_good_is_dropped_and_the_rest_go_on() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store
        .push(Event::Favourite {
            track_id: 777,
            on: true,
            at: 5,
        })
        .unwrap();
    store.push(Event::Play { track_id: 1, at: 6 }).unwrap();
    store
        .push(Event::Favourite {
            track_id: 8,
            on: true,
            at: 7,
        })
        .unwrap();
    let seen: Fake = Arc::default();
    let base = start_node(seen.clone()).await;
    let node = Node::new(&base, "tok").unwrap();
    pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert!(
        store.queued().is_empty(),
        "the refused heart went, the rest were sent"
    );
    let s = seen.lock().unwrap();
    assert_eq!(s.plays.len(), 1, "the play after it was sent");
    assert_eq!(s.hearts_on.len(), 1, "and the heart after it");
    assert_eq!(s.hearts_on[0]["track_id"], 8);
}

fn opts() -> SyncOptions {
    SyncOptions {
        name: "Laptop".into(),
        kind: "desktop".into(),
        ..Default::default()
    }
}

#[tokio::test]
async fn another_node_gets_nothing_from_this_store() {
    let seen: Fake = Arc::default();
    let base = start_node(seen.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let node = Node::new(&base, "tok").unwrap();
    pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert_eq!(
        store.index().node_id,
        "n1",
        "the first sync ties the store to its node"
    );
    store.push(Event::Play { track_id: 1, at: 5 }).unwrap();
    store
        .set_keep(Keep {
            albums: vec![7],
            ..Default::default()
        })
        .unwrap();

    // The same address now answers as another node (a friend's, or a reinstall)
    let before = {
        let mut s = seen.lock().unwrap();
        s.node_id = "n2".into();
        (s.manifests.len(), s.devices.len(), s.plays.len())
    };
    let r = pm_offline::sync(&store, &node, &opts()).await;
    assert!(
        matches!(&r, Err(pm_offline::SyncError::OtherNode { kept, node }) if kept == "n1" && node == "n2"),
        "{r:?}"
    );
    assert!(matches!(
        pm_offline::flush(&store, &node).await,
        Err(pm_offline::SyncError::OtherNode { .. })
    ));
    {
        let s = seen.lock().unwrap();
        assert_eq!(
            (s.manifests.len(), s.devices.len(), s.plays.len()),
            before,
            "no plays, hearts, keeps or device"
        );
    }
    assert_eq!(store.queued().len(), 1, "kept for its own node");
    assert_eq!(
        pm_offline::node_dir(dir.path(), "n2"),
        dir.path().join("n2"),
        "the app keeps each node in its own folder"
    );
}

#[tokio::test]
async fn a_download_is_kept_only_when_whole() {
    let seen: Fake = Arc::default();
    let base = start_node(seen.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store
        .set_keep(Keep {
            tracks: vec![1, 2],
            ..Default::default()
        })
        .unwrap();
    // Song 2 stopped after 300 bytes, and the node answers the resume with another range
    std::fs::write(dir.path().join("files/2.flac.part"), &song(2)[..300]).unwrap();
    std::fs::write(dir.path().join("files/2.flac.etag"), "\"e2\"").unwrap();
    seen.lock().unwrap().range_shift = 10;
    let node = Node::new(&base, "tok").unwrap();
    let r = pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert_eq!(r.downloaded, [1]);
    assert_eq!(r.failed.len(), 1, "{:?}", r.failed);
    assert_eq!(r.failed[0].0, 2);
    assert!(!dir.path().join("files/2.flac").exists(), "never a corrupt file");
    assert!(!store.index().tracks.contains_key(&2));

    // Next time the whole file comes again
    seen.lock().unwrap().range_shift = 0;
    let r = pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert_eq!(r.downloaded, [2]);
    assert_eq!(std::fs::read(dir.path().join("files/2.flac")).unwrap(), song(2));

    // A file the system cleared is no longer reported, so the node asks for it again
    std::fs::remove_file(dir.path().join("files/1.flac")).unwrap();
    let r = pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert_eq!(r.downloaded, [1]);
    let s = seen.lock().unwrap();
    let first = &s.manifests[s.manifests.len() - 2];
    let have: Vec<i64> = first["have"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["track_id"].as_i64().unwrap())
        .collect();
    assert_eq!(have, [2]);
    assert_eq!(std::fs::read(dir.path().join("files/1.flac")).unwrap(), song(1));
}

#[tokio::test]
async fn a_kept_playlist_goes_only_when_deleted() {
    let seen: Fake = Arc::default();
    let base = start_node(seen.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store
        .set_keep(Keep {
            playlists: vec!["p1".into()],
            ..Default::default()
        })
        .unwrap();
    let node = Node::new(&base, "tok").unwrap();
    pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert!(store.index().playlists.contains_key("p1"));
    for code in [500, 401, 403] {
        seen.lock().unwrap().playlist_status = Some(code);
        pm_offline::sync(&store, &node, &opts()).await.unwrap();
        assert!(store.index().playlists.contains_key("p1"), "kept after {code}");
    }
    seen.lock().unwrap().playlist_status = Some(404);
    pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert!(
        store.index().playlists.is_empty(),
        "gone when deleted on the node"
    );
}

/// Someone with music access: the node keeps no plays of theirs (the history is its owner's), so
/// those aren't sent. Sent, each was refused and held up the hearts after it and every later sync.
#[tokio::test]
async fn a_listeners_offline_plays_do_not_hold_up_the_sync() {
    let seen: Fake = Arc::default();
    seen.lock().unwrap().listener = true;
    let base = start_node(seen.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store.push(Event::Play { track_id: 1, at: 10 }).unwrap();
    store
        .push(Event::Favourite {
            track_id: 1,
            on: true,
            at: 11,
        })
        .unwrap();
    let node = Node::new(&base, "tok").unwrap();
    pm_offline::sync(&store, &node, &opts())
        .await
        .expect("the sync goes on");
    assert!(store.queued().is_empty(), "nothing waits");
    let seen = seen.lock().unwrap();
    assert_eq!(seen.hearts_on.len(), 1, "their bookmark arrived");
    assert!(seen.plays.is_empty());
}

/// A raw request, to send any `Host` and path.
async fn raw_get(addr: std::net::SocketAddr, path: &str, host: &str) -> String {
    raw_get_keyed(addr, path, host, None).await
}

/// [`raw_get`] with the local server's key.
async fn raw_get_keyed(addr: std::net::SocketAddr, path: &str, host: &str, key: Option<&str>) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let auth = key
        .map(|k| format!("Authorization: Bearer {k}\r\n"))
        .unwrap_or_default();
    let mut c = tokio::net::TcpStream::connect(addr).await.unwrap();
    c.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{auth}Connection: close\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut out = String::new();
    c.read_to_string(&mut out).await.unwrap();
    out
}

#[tokio::test]
async fn the_local_server_answers_only_itself_and_its_files() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(dir.path()).unwrap());
    std::fs::write(dir.path().join("ui/index.html"), "<html>the web UI</html>").unwrap();
    std::fs::write(dir.path().join("ui/app.js"), "console.log('app')").unwrap();
    std::fs::write(dir.path().join("ui/other.txt"), "not a UI file").unwrap();
    store.push(Event::Play { track_id: 1, at: 1 }).unwrap();
    let served = pm_offline::server::serve(store).await.unwrap();
    let addr = served.addr;
    let me = format!("127.0.0.1:{}", addr.port());

    let ok = raw_get(addr, "/app.js", &me).await;
    assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
    assert!(ok.ends_with("console.log('app')"));
    let local = raw_get_keyed(
        addr,
        "/v1/info",
        &format!("localhost:{}", addr.port()),
        Some(&served.key),
    )
    .await;
    assert!(local.starts_with("HTTP/1.1 200"), "{local}");
    // Only the UI's own files; anything else is the page
    for path in [
        "/other.txt",
        "/../queue.jsonl",
        "/C:queue.jsonl",
        "/%2e%2e/index.json",
        "/ui/app.js",
    ] {
        let r = raw_get(addr, path, &me).await;
        assert!(r.ends_with("<html>the web UI</html>"), "{path}: {r}");
    }
    // A page that rebinds its own name to 127.0.0.1
    for path in ["/v1/offline", "/v1/me", "/"] {
        let r = raw_get(addr, path, &format!("evil.example:{}", addr.port())).await;
        assert!(r.starts_with("HTTP/1.1 403"), "{path}: {r}");
    }
    let posted = reqwest::Client::new()
        .post(format!("http://{me}/v1/library/history"))
        .header(header::ORIGIN, "https://evil.example")
        .json(&json!({"track_id": 1}))
        .send()
        .await
        .unwrap();
    assert_eq!(posted.status(), 403);
}

#[tokio::test]
async fn a_slow_transcode_fails_only_its_song() {
    let seen: Fake = Arc::default();
    let base = start_node(seen.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store
        .set_keep(Keep {
            tracks: vec![1, 2],
            ..Default::default()
        })
        .unwrap();
    seen.lock().unwrap().slow = Some(1);
    let wait = std::time::Duration::from_millis(300);
    let node = Node::new(&base, "tok")
        .unwrap()
        .with_download_timeouts(wait, wait);
    let r = pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert_eq!(r.downloaded, [2], "the sync goes on");
    assert_eq!(r.failed.len(), 1, "{:?}", r.failed);
    assert_eq!(r.failed[0].0, 1);
    assert!(r.failed[0].1.contains("timed out"), "{:?}", r.failed);
    // Once the node is quicker, the song comes
    seen.lock().unwrap().slow = None;
    let r = pm_offline::sync(&store, &node, &opts()).await.unwrap();
    assert_eq!(r.downloaded, [1]);
}

/// The page names the install script and its styles (pm-web pwa.js, pwa.css): the device keeps
/// them with the page, so its offline copy loads them as what they are, not as the page.
#[tokio::test]
async fn the_offline_page_keeps_its_install_script() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(dir.path()).unwrap());
    std::fs::write(dir.path().join("ui/index.html"), "<html>the web UI</html>").unwrap();
    std::fs::write(dir.path().join("ui/pwa.js"), "console.log('pwa')").unwrap();
    std::fs::write(dir.path().join("ui/pwa.css"), ".install-btn{}").unwrap();
    let addr = pm_offline::server::serve(store).await.unwrap().addr;
    let me = format!("127.0.0.1:{}", addr.port());
    for (path, body, mime) in [
        ("/pwa.js", "console.log('pwa')", "text/javascript"),
        ("/pwa.css", ".install-btn{}", "text/css"),
    ] {
        let r = raw_get(addr, path, &me).await;
        assert!(r.starts_with("HTTP/1.1 200"), "{path}: {r}");
        assert!(
            r.to_lowercase().contains(&format!("content-type: {mime}")),
            "{path}: {r}"
        );
        assert!(r.ends_with(body), "{path}: {r}");
    }
}

/// The web UI kept for offline use is sent again only when it changed on the node, or when the kept
/// copy is gone.
#[tokio::test]
async fn the_kept_web_ui_is_fetched_again_only_when_it_changed() {
    type Ui = Arc<Mutex<(&'static str, Vec<u16>)>>;
    let ui: Ui = Arc::new(Mutex::new(("one", Vec::new())));
    let app_js = get(|State(ui): State<Ui>, h: HeaderMap| async move {
        let mut ui = ui.lock().unwrap();
        let tag = format!("W/\"{}\"", ui.0);
        let same = h.get(header::IF_NONE_MATCH).is_some_and(|v| *v == tag);
        let status = if same {
            StatusCode::NOT_MODIFIED
        } else {
            StatusCode::OK
        };
        ui.1.push(status.as_u16());
        let body = if same { "" } else { ui.0 };
        (status, [(header::ETAG, tag)], body).into_response()
    });
    let node = Router::new()
        .route("/app.js", app_js)
        .with_state(ui.clone())
        .fallback_service(fake_node(Arc::default()).reset_fallback());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, node).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let node = Node::new(&base, "tok").unwrap();
    let kept = dir.path().join("ui/app.js");
    for (what, now, status) in [
        ("first", "one", 200),
        ("the same", "one", 304),
        ("changed", "two", 200),
        ("the same again", "two", 304),
        ("the kept file gone", "two", 200),
    ] {
        ui.lock().unwrap().0 = now;
        if what == "the kept file gone" {
            std::fs::remove_file(&kept).unwrap();
        }
        pm_offline::sync(&store, &node, &opts()).await.unwrap();
        assert_eq!(ui.lock().unwrap().1.pop(), Some(status), "{what}");
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), now, "{what}");
    }
}

/// The page also loads the usage and help scripts and the help's styles (index.html): they are
/// kept and served as what they are. One of the page's files that is not kept yet (the last
/// sync was with an older app) is not found, never answered with the page itself.
#[tokio::test]
async fn the_offline_page_keeps_every_file_it_loads() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(dir.path()).unwrap());
    std::fs::write(dir.path().join("ui/index.html"), "<html>the web UI</html>").unwrap();
    let addr = pm_offline::server::serve(store).await.unwrap().addr;
    let me = format!("127.0.0.1:{}", addr.port());
    let files = [
        ("/usage.js", "window.PM_USAGE = {}", "text/javascript"),
        ("/feedback.js", "window.PM_FEEDBACK = {}", "text/javascript"),
        ("/feedback.css", ".fb-open{}", "text/css"),
    ];
    for (path, _, _) in files {
        let r = raw_get(addr, path, &me).await;
        assert!(r.starts_with("HTTP/1.1 404"), "{path} before it is kept: {r}");
        assert!(!r.contains("the web UI"), "{path}: {r}");
    }
    for (path, body, _) in files {
        std::fs::write(dir.path().join("ui").join(&path[1..]), body).unwrap();
    }
    for (path, body, mime) in files {
        let r = raw_get(addr, path, &me).await;
        assert!(r.starts_with("HTTP/1.1 200"), "{path}: {r}");
        assert!(
            r.to_lowercase().contains(&format!("content-type: {mime}")),
            "{path}: {r}"
        );
        assert!(r.ends_with(body), "{path}: {r}");
    }
    // A path of the app (not a file of it) is still the page
    let r = raw_get(addr, "/albums", &me).await;
    assert!(r.ends_with("<html>the web UI</html>"), "{r}");
}

/// The limit the person set: a sync downloads what fits, stops before the next song, says why
/// and where it stood; removing something (stop keeping it) frees room for the rest. Keeping and
/// letting go are the device's own: nothing on the node changes but the device's record.
#[tokio::test]
async fn a_sync_stops_at_the_limit_and_says_so() {
    use pm_offline::{KeepItem, Label, Progress, ProgressSink};
    let seen: Fake = Arc::default();
    let base = start_node(seen.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let label = Label {
        title: "Album".into(),
        sub: "Artist".into(),
        songs: Some(2),
    };
    assert!(store.keep(&KeepItem::Album(7), true, Some(label)).unwrap());
    let told: Arc<Mutex<Vec<Progress>>> = Arc::default();
    let t2 = told.clone();
    let one = song(1).len() as u64;
    let capped = SyncOptions {
        cap_bytes: Some(one + 10),
        progress: Some(ProgressSink(Arc::new(move |p| {
            t2.lock().unwrap().push(p.clone())
        }))),
        ..opts()
    };
    let node = Node::new(&base, "tok").unwrap();
    let r = pm_offline::sync(&store, &node, &capped).await.unwrap();
    assert_eq!(r.downloaded, [1]);
    let why = r.full.clone().expect("stopped at the limit");
    assert!(why.contains("limit"), "{why}");
    let last = told.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        (last.running, last.wanted, last.done, last.full.as_deref()),
        (false, 2, 1, Some(why.as_str()))
    );
    assert!(told
        .lock()
        .unwrap()
        .iter()
        .any(|p| p.current.as_deref() == Some("Song 1")));
    let s = pm_offline::summary(&store.index());
    assert_eq!(
        (s.items[0].here, s.items[0].bytes, s.track_ids.clone()),
        (1, one, vec![1])
    );

    // A disk that would be left too full stops it the same way
    let full = SyncOptions {
        keep_free: u64::MAX / 4,
        ..opts()
    };
    let r = pm_offline::sync(&store, &node, &full).await.unwrap();
    if pm_offline::sync::free_bytes(dir.path()).is_some() {
        assert!(r.full.as_deref().is_some_and(|w| w.contains("free")), "{r:?}");
        assert!(r.downloaded.is_empty());
    }

    // Room made by letting go: the album goes (its song first, before any download), and a song
    // kept on its own then fits under the same limit
    assert!(store.keep(&KeepItem::Album(7), false, None).unwrap());
    assert!(store.keep(&KeepItem::Track(2), true, None).unwrap());
    let r = pm_offline::sync(&store, &node, &capped).await.unwrap();
    assert_eq!(
        (r.removed.clone(), r.downloaded.clone(), r.full.clone()),
        (vec![1], vec![2], None)
    );
    assert!(!dir.path().join("files/1.flac").exists());
    assert!(store.index().labels.is_empty() || !store.index().labels.contains_key("album:7"));

    // What to keep changed while a sync runs (Remove all, another limit): it stops before the
    // next song, and says it is over
    assert!(store.keep(&KeepItem::Track(2), false, None).unwrap());
    assert!(store.keep(&KeepItem::Album(7), true, None).unwrap());
    let t3: Arc<Mutex<Vec<Progress>>> = Arc::default();
    let t4 = t3.clone();
    let stopping = SyncOptions {
        stop: Some(pm_offline::StopCheck(Arc::new(|| true))),
        progress: Some(ProgressSink(Arc::new(move |p| {
            t4.lock().unwrap().push(p.clone())
        }))),
        ..opts()
    };
    let r = pm_offline::sync(&store, &node, &stopping).await.unwrap();
    assert!(r.downloaded.is_empty(), "{r:?}");
    assert!(!t3.lock().unwrap().last().unwrap().running);

    // Remove all: the device's copies go, and only the device's record changed on the node
    store.keep_nothing().unwrap();
    let r = pm_offline::sync(&store, &node, &capped).await.unwrap();
    assert_eq!(r.removed, [2]);
    assert!(store.index().tracks.is_empty() && store.index().labels.is_empty());
    let last = seen.lock().unwrap().manifests.last().cloned().unwrap();
    assert_eq!(last["keep"]["albums"], json!([]));
    assert_eq!(last["keep"]["tracks"], json!([]));
}

#[tokio::test]
async fn actual_download_bytes_obey_the_cap_even_with_a_stale_manifest() {
    for chunked in [false, true] {
        let seen: Fake = Arc::new(Mutex::new(Seen {
            manifest_bytes: Some(1),
            chunked,
            ..Default::default()
        }));
        let base = start_node(seen).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store
            .set_keep(Keep {
                tracks: vec![1],
                ..Default::default()
            })
            .unwrap();
        let cap = song(1).len() as u64 - 100;
        let r = pm_offline::sync(
            &store,
            &Node::new(&base, "tok").unwrap(),
            &SyncOptions {
                cap_bytes: Some(cap),
                ..opts()
            },
        )
        .await
        .unwrap();
        assert!(
            r.full.as_deref().is_some_and(|s| s.contains("limit")),
            "chunked={chunked}: {r:?}"
        );
        assert!(r.downloaded.is_empty());
        assert!(store.index().tracks.is_empty());
        assert!(!dir.path().join("files/1.flac").exists());
        assert!(pm_offline::sync::download_bytes(dir.path()).unwrap() <= cap);
    }
}

#[tokio::test]
async fn retained_partial_songs_count_against_the_cap() {
    let base = start_node(Arc::default()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store
        .set_keep(Keep {
            albums: vec![7],
            ..Default::default()
        })
        .unwrap();
    let part = dir.path().join("files/2.flac.part");
    std::fs::write(&part, &song(2)[..500]).unwrap();
    std::fs::write(dir.path().join("files/2.flac.etag"), "\"e2\"").unwrap();
    let r = pm_offline::sync(
        &store,
        &Node::new(&base, "tok").unwrap(),
        &SyncOptions {
            cap_bytes: Some(1000),
            ..opts()
        },
    )
    .await
    .unwrap();
    assert!(r.full.is_some(), "{r:?}");
    assert!(r.downloaded.is_empty());
    assert_eq!(std::fs::read(part).unwrap(), song(2)[..500]);
    assert_eq!(pm_offline::sync::download_bytes(dir.path()).unwrap(), 500);
}

#[tokio::test]
async fn final_progress_sees_the_downloaded_collection_metadata() {
    let base = start_node(Arc::default()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(dir.path()).unwrap());
    store
        .set_keep(Keep {
            tracks: vec![2],
            playlists: vec!["p1".into()],
            ..Default::default()
        })
        .unwrap();
    let completed: Arc<Mutex<Vec<pm_offline::Summary>>> = Arc::default();
    let (observed, view) = (completed.clone(), store.clone());
    let r = pm_offline::sync(
        &store,
        &Node::new(&base, "tok").unwrap(),
        &SyncOptions {
            progress: Some(pm_offline::ProgressSink(Arc::new(move |p| {
                if !p.running {
                    observed.lock().unwrap().push(pm_offline::summary(&view.index()));
                }
            }))),
            ..opts()
        },
    )
    .await
    .unwrap();
    assert_eq!(r.downloaded, [2]);
    let done = completed.lock().unwrap();
    assert_eq!(done.len(), 1);
    let collection = done[0].items.iter().find(|i| i.kind == "playlist").unwrap();
    assert_eq!((collection.here, collection.songs), (1, 2));
}

/// Other apps on the device reach `127.0.0.1` too: every `/v1` route of the local server needs
/// the key it made at its start, sent as `Authorization: Bearer <key>`; a song's file and a cover
/// also take it as `?token=` (the audio element and `<img>` load them by address). The page itself
/// loads without it.
#[tokio::test]
async fn the_local_server_needs_its_key() {
    let base = start_node(Arc::default()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(dir.path()).unwrap());
    store
        .set_keep(Keep {
            albums: vec![7],
            ..Default::default()
        })
        .unwrap();
    pm_offline::sync(&store, &Node::new(&base, "tok").unwrap(), &opts())
        .await
        .unwrap();
    let served = pm_offline::server::serve(store.clone()).await.unwrap();
    let (local, key) = (format!("http://{}", served.addr), served.key.clone());
    let http = reqwest::Client::new();
    let ask = |method: reqwest::Method, path: &str| {
        let r = http.request(method.clone(), format!("{local}{path}"));
        match method.as_str() {
            "PUT" | "POST" => r.json(&json!({"track_id": 1})),
            _ => r,
        }
    };
    let routes = [
        (reqwest::Method::GET, "/v1/offline"),
        (reqwest::Method::GET, "/v1/info"),
        (reqwest::Method::PUT, "/v1/favourites"),
        (reqwest::Method::POST, "/v1/library/history"),
        (reqwest::Method::GET, "/v1/library/tracks/1/file"),
        (reqwest::Method::GET, "/v1/library/albums/7/cover"),
        (reqwest::Method::GET, "/v1/zones/z/queue"),
    ];
    let queued = store.queued().len();
    for (method, path) in &routes {
        let none = ask(method.clone(), path).send().await.unwrap();
        assert_eq!(none.status(), 401, "{method} {path} with no key");
        let wrong = ask(method.clone(), path)
            .bearer_auth("0".repeat(64))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), 401, "{method} {path} with a wrong key");
        let sep = if path.contains('?') { '&' } else { '?' };
        let wrong_q = ask(method.clone(), &format!("{path}{sep}token=x"))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong_q.status(), 401, "{method} {path} with a wrong ?token=");
    }
    assert_eq!(store.queued().len(), queued, "nothing was queued for the node");
    assert!(!store.index().is_favourite(1));
    let page = http.get(format!("{local}/downloads")).send().await.unwrap();
    assert_eq!(page.status(), 200, "the page loads without the key");
    assert_eq!(page.text().await.unwrap(), "<html>the web UI</html>");

    // With the key
    let off = ask(reqwest::Method::GET, "/v1/offline")
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(off.status(), 200);
    let off: Value = off.json().await.unwrap();
    assert_eq!(off["albums"][0]["track_ids"], json!([1, 2]));
    for path in ["/v1/library/tracks/1/file", "/v1/library/albums/7/cover"] {
        let by_header = ask(reqwest::Method::GET, path)
            .bearer_auth(&key)
            .send()
            .await
            .unwrap();
        assert_eq!(by_header.status(), 200, "{path} with the key");
        let by_address = ask(reqwest::Method::GET, &format!("{path}?token={key}"))
            .send()
            .await
            .unwrap();
        assert_eq!(by_address.status(), 200, "{path} with ?token=");
    }
    assert_eq!(
        song(1),
        ask(
            reqwest::Method::GET,
            &format!("/v1/library/tracks/1/file?token={key}")
        )
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap()
        .as_ref()
    );
    // The key in the address only where the page loads by address
    let in_query = ask(reqwest::Method::GET, &format!("/v1/offline?token={key}"))
        .send()
        .await
        .unwrap();
    assert_eq!(in_query.status(), 401, "?token= only for files and covers");
    for (method, path) in [
        (reqwest::Method::PUT, "/v1/favourites"),
        (reqwest::Method::POST, "/v1/library/history"),
    ] {
        let r = ask(method.clone(), path).bearer_auth(&key).send().await.unwrap();
        assert_eq!(r.status(), 200, "{method} {path} with the key");
    }
    assert!(store.index().is_favourite(1));
    assert_eq!(store.queued().len(), queued + 2);
    // Another start, another key
    let again = pm_offline::server::serve(store.clone()).await.unwrap();
    assert_ne!(again.key, key);
    let old_key = http
        .get(format!("http://{}/v1/offline", again.addr))
        .bearer_auth(&key)
        .send()
        .await
        .unwrap();
    assert_eq!(old_key.status(), 401, "the last start's key");
}
