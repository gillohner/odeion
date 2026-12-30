//! Playlist sync against a local Pubky testnet. Needs `pubky-testnet`
//! running on the default ports (`cargo install pubky-testnet && pubky-testnet`)
//! and `PM_TESTNET=1`; skipped otherwise, so CI stays hermetic.
// The sync future a test spawns (`tokio::spawn`, which needs it Send) nests deeper than the
// default limit of 128 lets the compiler check
#![recursion_limit = "256"]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use pm_api::sync::PubkySync;
use pm_api::{router, NodeSettings, NodeState};
use pm_audio::PipelineConfig;
use pm_library::Library;
use pm_pubky::homeserver::NodeHomeserver;
use pm_pubky::{v1, Visibility};
use pm_zones::OutputRegistry;
use pubky::{ClientId, Keypair, Pubky, PublicKey};
use std::sync::Arc;
use tower::ServiceExt;

/// The testnet's built-in homeserver.
const TESTNET_HOMESERVER: &str = "8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo";

fn enabled() -> bool {
    std::env::var("PM_TESTNET").map(|v| v == "1").unwrap_or(false)
}

fn node(dir: &std::path::Path, name: &str) -> Arc<NodeState> {
    let db = dir.join(format!("{name}.sqlite"));
    NodeState::new(
        NodeSettings {
            name: name.into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.join("art"),
            mirror_dir: dir.join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            // Public reads without a session resolve users on the testnet too
            pubky: pm_pubky::PmPubkyConfig {
                network: pm_pubky::config::Network::Testnet,
                ..Default::default()
            },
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
    )
}

/// Bring the homeserver's files into `dest` as a job; wait for it and return the last progress.
async fn bring(app: &axum::Router, dest: &std::path::Path) -> serde_json::Value {
    let (st, job) = call(
        app,
        "POST",
        "/v1/pubky/files/mirror",
        Some(serde_json::json!({"dest": dest})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{job}");
    if job["finished"] == true {
        return job;
    }
    let id = job["id"].as_str().unwrap().to_string();
    for _ in 0..1200 {
        let (_, p) = call(app, "GET", &format!("/v1/pubky/files/jobs/{id}"), None).await;
        if p["finished"] == true {
            return p;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("bringing files did not finish");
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn playlists_round_trip_through_the_private_folder() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let keypair = Keypair::random();
    let signer = pubky.signer(keypair.clone());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);

    let dir = tempfile::tempdir().unwrap();
    // Node A creates a playlist and pushes it.
    let a = node(dir.path(), "a");
    let app_a = router(a.clone());
    let (st, pl) = call(
        &app_a,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Testnet mix",
            "uris": ["https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    let sync_a = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    a.set_sync(Some(sync_a.clone()));
    let r = sync_a.sync(&a.library).await.unwrap();
    assert_eq!((r.pushed, r.pulled, r.deleted), (1, 0, 0), "{r:?}");
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let (_, list) = call(&app_a, "GET", "/v1/playlists", None).await;
    assert_eq!(list[0]["synced"], true);

    // The playlist is a private v1 collection (ADR 0014), nothing in the old folder or public.
    let heads = homeserver
        .v1_heads(
            &z32,
            v1::Root::Priv,
            v1::SOCIAL_NAMESPACE,
            Some(sync_a.session()),
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    assert_eq!(heads.len(), 1, "{heads:?}");
    assert_eq!(heads[&id].path, format!("/priv/social/v1/posts/{id}/{id}.json"));
    let body: serde_json::Value = serde_json::from_slice(
        &homeserver
            .get_bytes(
                &z32,
                &heads[&id].path,
                Visibility::Private,
                Some(sync_a.session()),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["kind"], "collection");
    assert!(homeserver
        .read_music_posts(
            &z32,
            Visibility::Private,
            Some(sync_a.session()),
            pm_pubky::homeserver::ListBounds::OWNER
        )
        .await
        .unwrap()
        .is_empty());
    assert!(homeserver
        .v1_heads(
            &z32,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            pm_pubky::homeserver::ListBounds::OWNER
        )
        .await
        .unwrap()
        .0
        .is_empty());

    // An edit is a second version; the pull on A takes nothing back.
    let (st, _) = call(
        &app_a,
        "PUT",
        &format!("/v1/playlists/{id}"),
        Some(serde_json::json!({"name": "Testnet mix 2"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let r = sync_a.sync(&a.library).await.unwrap();
    assert_eq!((r.pushed, r.pulled), (1, 0), "{r:?}");
    let heads = homeserver
        .v1_heads(
            &z32,
            v1::Root::Priv,
            v1::SOCIAL_NAMESPACE,
            Some(sync_a.session()),
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    assert_eq!(heads[&id].versions.len(), 2);

    // Node B (fresh database, same user) pulls it.
    let signer_b = pubky.signer(keypair.clone());
    let session_b = signer_b
        .signin_blocking(ClientId::new("pm-api-test-b").unwrap())
        .await
        .unwrap();
    let b = node(dir.path(), "b");
    let sync_b = Arc::new(PubkySync::from_session(homeserver.clone(), session_b));
    let r = sync_b.sync(&b.library).await.unwrap();
    assert_eq!((r.pushed, r.pulled, r.deleted), (0, 1, 0), "{r:?}");
    let app_b = router(b.clone());
    let (st, got) = call(&app_b, "GET", &format!("/v1/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(got["summary"]["name"], "Testnet mix 2");

    // Deleting on A removes it remotely; B's next sync keeps its local copy (no tombstone pull yet).
    let (st, _) = call(&app_a, "DELETE", &format!("/v1/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let r = sync_a.sync(&a.library).await.unwrap();
    assert_eq!(r.deleted, 1, "{r:?}");
    assert!(homeserver
        .v1_heads(
            &z32,
            v1::Root::Priv,
            v1::SOCIAL_NAMESPACE,
            Some(sync_a.session()),
            pm_pubky::homeserver::ListBounds::OWNER
        )
        .await
        .unwrap()
        .0
        .is_empty());

    // Private files: upload a WAV, list it, mirror it into node B's folder.
    let wav = dir.path().join("song.wav");
    {
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 8000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&wav, spec).unwrap();
        for i in 0..800 {
            w.write_sample((i % 100) as i16).unwrap();
        }
        w.finalize().unwrap();
    }
    let bytes = std::fs::read(&wav).unwrap();
    let remote = format!(
        "{}{}",
        pm_pubky::homeserver::PRIVATE_FILES_DIR,
        pm_api::files::remote_name(&bytes, &wav)
    );
    sync_a.upload_private(&remote, bytes.clone()).await.unwrap();
    let listed = sync_a.list_private_files().await.unwrap();
    assert!(listed.iter().any(|f| f.path == remote), "{listed:?}");
    b.set_sync(Some(sync_b.clone()));
    let mirror = dir.path().join("mirror-b");
    let r = bring(&app_b, &mirror).await;
    assert_eq!(
        (r["done"].as_u64(), r["failed"].as_u64()),
        (Some(1), Some(0)),
        "{r}"
    );
    // Under its own name, without the hash prefix
    assert_eq!(std::fs::read(mirror.join("song.wav")).unwrap(), bytes);
    let (_, plan) = call(
        &app_b,
        "POST",
        "/v1/pubky/files/mirror",
        Some(serde_json::json!({"dest": mirror, "dry_run": true})),
    )
    .await;
    assert_eq!(
        (plan["total"].as_u64(), plan["skipped"].as_u64()),
        (Some(0), Some(1)),
        "{plan}"
    );
    // Public listing must not see it.
    assert!(pubky
        .public_storage()
        .list((&PublicKey::try_from(z32.as_str()).unwrap(), "/pub/pubky.music/"))
        .unwrap()
        .send()
        .await
        .map(|v| v.is_empty())
        .unwrap_or(true));
}

/// Tags move to social v1 (`/pub/social/v1/tags/<id>.json`, STEWARD-SOCIAL-V1-MUSIC.md A.4):
/// a node's older tags, in `/pub/pubky.app/tags/` (before 2026-10-21) and `/pub/pubky.music/tags/`
/// (until 2026-10-26), move there once with the same id; tags on `pubky://` objects stay; new tags
/// go straight to v1; another app's v1 tag is read once and never again; the move is idempotent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tags_move_to_social_v1() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    use pubky_app_specs::traits::HashId;
    let pubky = Pubky::testnet().unwrap();
    let keypair = Keypair::random();
    let signer = pubky.signer(keypair.clone());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-tags").unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    // What older nodes wrote: a tag on a TIDAL link in each old folder, one on a pubky:// post
    let oldest = pubky_app_specs::PubkyAppTag::new("https://tidal.com/album/199574241".into(), "lol".into());
    let older = pubky_app_specs::PubkyAppTag::new(
        "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862".into(),
        "calm".into(),
    );
    let internal = pubky_app_specs::PubkyAppTag::new(
        format!("pubky://{z32}/pub/pubky.app/posts/0034A0X7NJ52G"),
        "nice".into(),
    );
    let (oldest_id, older_id, int_id) = (oldest.create_id(), older.create_id(), internal.create_id());
    for (path, tag) in [
        (format!("/pub/pubky.app/tags/{oldest_id}"), &oldest),
        (format!("/pub/pubky.music/tags/{older_id}"), &older),
        (format!("/pub/pubky.app/tags/{int_id}"), &internal),
    ] {
        homeserver.write_object(&session, &path, tag).await.unwrap();
    }
    // Another app's v1 tag on a post: not music
    let raw = z32.strip_prefix("pubky").unwrap_or(&z32);
    let (other, _, other_path) = v1::music_tag(
        &format!("pubky://{raw}/pub/social/v1/posts/0034A0X7NJ52G"),
        "wow",
        1_792_540_800_000_000,
    )
    .unwrap();
    homeserver
        .write_object(&session, &other_path, &other)
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let n = node(dir.path(), "tags");
    let app = router(n.clone());
    let (st, t) = call(
        &app,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({"uri": "https://tidal.com/album/199574241", "label": "Music"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{t}");
    assert_eq!(t["label"], "music");
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    n.set_sync(Some(sync.clone()));
    let r = sync.sync(&n.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let mut on_v1: Vec<String> = homeserver
        .public_paths(&z32, "/pub/social/v1/tags/")
        .await
        .unwrap();
    on_v1.sort();
    for id in [&oldest_id, &older_id] {
        assert!(
            on_v1.contains(&format!("/pub/social/v1/tags/{id}.json")),
            "moved with its id: {on_v1:?}"
        );
    }
    assert_eq!(
        on_v1.len(),
        4,
        "two moved, the new one, the other app's: {on_v1:?}"
    );
    assert!(homeserver
        .public_paths(&z32, "/pub/pubky.music/tags/")
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        homeserver
            .public_paths(&z32, "/pub/pubky.app/tags/")
            .await
            .unwrap(),
        vec![format!("/pub/pubky.app/tags/{int_id}")],
        "a tag on a pubky:// post stays"
    );
    // The node has all three music tags, and remembers the other app's tag on a post in skipped_posts
    let (_, mine) = call(&app, "GET", "/v1/tags", None).await;
    assert_eq!(mine["tags"].as_array().unwrap().len(), 3, "{mine}");
    let tags = homeserver.read_music_tags(&z32).await.unwrap();
    assert_eq!(tags.tags.len(), 3, "{tags:?}");
    assert!(tags
        .tags
        .iter()
        .all(|t| t.path.starts_with("/pub/social/v1/tags/")));
    assert!(tags.not_music.is_empty(), "{:?}", tags.not_music);
    assert_eq!(tags.skipped_posts.len(), 1, "{:?}", tags.skipped_posts);
    // Replace the skipped post's file content on the homeserver with a music tag before the second
    // sync: if the second sync fetched that file again, `r2.pulled` would be 1 instead of 0.
    let (probe_tag, _, _) = pm_pubky::v1::music_tag(
        "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862",
        "probe",
        1_700_000_000_000_000,
    )
    .unwrap();
    homeserver
        .write_object(sync.session(), &other_path, &probe_tag)
        .await
        .unwrap();
    let r2 = sync.sync(&n.library).await.unwrap();
    assert!(r2.errors.is_empty(), "{:?}", r2.errors);
    assert_eq!((r2.pulled, r2.pushed), (0, 0), "{r2:?}");
    // Untagging deletes the v1 file
    let (st, _) = call(
        &app,
        "DELETE",
        "/v1/tags?uri=https://tidal.com/album/199574241&label=music",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    sync.sync(&n.library).await.unwrap();
    assert_eq!(
        homeserver
            .public_paths(&z32, "/pub/social/v1/tags/")
            .await
            .unwrap()
            .len(),
        3
    );
}

/// The old private envelopes (ADR 0006) move to v1 on a node's first sync: a playlist becomes a
/// collection, a rated review a music review, a favourite a v1 bookmark. The old files stay.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn old_private_objects_move_to_v1_once() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    use pm_pubky::schemas::{MusicContent, MusicPost, Playlist, PlaylistItem, Review};
    let pubky = Pubky::testnet().unwrap();
    let keypair = Keypair::random();
    let signer = pubky.signer(keypair.clone());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let song = "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862";

    // What a node wrote before step 3
    let mb = pm_model::MusicUri::parse(song).unwrap();
    let playlist = MusicPost::new(MusicContent::Playlist(Playlist::new(
        "Old mix",
        None,
        None,
        vec![PlaylistItem::new(&mb)],
    )));
    let pl_id = playlist.create_id();
    let review = MusicPost::new(MusicContent::Review(Review::new(&mb, Some(4), "Good")));
    let rv_id = review.create_id();
    for (id, post) in [(&pl_id, &playlist), (&rv_id, &review)] {
        homeserver
            .write_object(&session, &MusicPost::path(id, Visibility::Private), &post.post)
            .await
            .unwrap();
    }
    let fav = pm_pubky::Bookmark::new(mb.clone());
    homeserver
        .write_object(
            &session,
            &pm_pubky::Bookmark::path(&fav.id, Visibility::Private),
            &fav.to_bookmark(),
        )
        .await
        .unwrap();

    let dir = tempfile::tempdir().unwrap();
    let n = node(dir.path(), "n");
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    let r = sync.sync(&n.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert_eq!((r.pulled, r.pushed), (3, 3), "{r:?}");

    let social = homeserver
        .v1_heads(
            &z32,
            v1::Root::Priv,
            v1::SOCIAL_NAMESPACE,
            Some(sync.session()),
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    assert_eq!(
        social[&pl_id].path,
        format!("/priv/social/v1/posts/{pl_id}/{pl_id}.json")
    );
    let music = homeserver
        .v1_heads(
            &z32,
            v1::Root::Priv,
            "music",
            Some(sync.session()),
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    let body: serde_json::Value = serde_json::from_slice(
        &homeserver
            .get_bytes(
                &z32,
                &music[&rv_id].path,
                Visibility::Private,
                Some(sync.session()),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["kind"], "review");
    assert_eq!(body["embed"], song);
    let favs = homeserver.read_v1_bookmarks(sync.session()).await.unwrap();
    assert_eq!(favs.len(), 1);
    assert_eq!(favs[0].1, mb.to_url());
    // The old files are still there
    assert_eq!(
        homeserver
            .read_music_posts(
                &z32,
                Visibility::Private,
                Some(sync.session()),
                pm_pubky::homeserver::ListBounds::OWNER
            )
            .await
            .unwrap()
            .len(),
        2
    );

    // Once only: the next sync moves nothing
    let r = sync.sync(&n.library).await.unwrap();
    assert_eq!((r.pulled, r.pushed, r.deleted), (0, 0, 0), "{r:?}");
}

/// A session approved before the node used its current folders (STEWARD-FIX-resign.md): the
/// status says so, a sync ends with the plain notice and keeps the queue, and a new approval
/// with every folder clears it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_old_session_asks_to_sign_in_again() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let approve = |caps: &'static str| {
        let homeserver = homeserver.clone();
        let signer = signer.clone();
        async move {
            let flow = homeserver.start_login("pm-api-test").unwrap();
            let granted: pubky::Capabilities = caps.parse().unwrap();
            signer
                .approve_auth_with_capabilities(flow.url(), &granted)
                .await
                .unwrap();
            flow.await_approval().await.unwrap()
        }
    };

    let dir = tempfile::tempdir().unwrap();
    let n = node(dir.path(), "old");
    let app = router(n.clone());
    let (st, _) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Queued",
            "uris": ["https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // The approval the owner's node got before step 3
    let old = approve("/priv/pubky.music/:rw,/priv/pubky.app/:rw,/pub/pubky.app/:rw").await;
    n.set_sync(Some(Arc::new(PubkySync::from_session(homeserver.clone(), old))));
    let (_, pk) = call(&app, "GET", "/v1/pubky", None).await;
    assert_eq!(pk["needs_resign"], true, "{pk}");
    assert!(
        pk["missing"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m == "/priv/social/v1/:rw"),
        "{pk}"
    );
    assert!(pk["notice"]
        .as_str()
        .unwrap()
        .starts_with("This node needs permission"));
    let (st, r) = call(&app, "POST", "/v1/pubky/sync", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let errors = r["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1, "{r}");
    assert_eq!(errors[0], pm_api::sync::RESIGN_NOTICE);
    assert!(!r.to_string().contains("403"), "no raw 403: {r}");
    let (_, pk) = call(&app, "GET", "/v1/pubky", None).await;
    assert_eq!(pk["unsynced"], 1, "the queue stays: {pk}");

    // Sign in again, approving everything the node asks for
    let full = approve(pm_pubky::homeserver::LOGIN_CAPABILITIES).await;
    let key = full.public_key().z32();
    // A contact derived by a node before 2026-12-14, with the SDK's `pubky` prefix: the plain key's now
    n.set_contact(&pm_api::state::profile_url(&format!("pubky{key}")))
        .unwrap();
    n.set_sync(Some(Arc::new(PubkySync::from_session(homeserver.clone(), full))));
    assert_eq!(n.contact(), pm_api::state::profile_url(&key));
    let (_, pk) = call(&app, "GET", "/v1/pubky", None).await;
    assert_eq!(pk["needs_resign"], false, "{pk}");
    // The signed-in user as the plain 52-character key, not the SDK's `pubky<z32>`
    assert_eq!(pk["user"].as_str(), Some(key.as_str()), "{pk}");
    assert_eq!(key.len(), 52);
    assert!(pk.get("missing").is_none(), "{pk}");
    let (_, r) = call(&app, "POST", "/v1/pubky/sync", None).await;
    assert!(r["errors"].as_array().unwrap().is_empty(), "{r}");
    let (_, pk) = call(&app, "GET", "/v1/pubky", None).await;
    assert_eq!(pk["unsynced"], 0, "{pk}");
}

/// Sharing a playlist publishes the same version under /pub/social/v1/posts/ (plan_publish, no
/// slug); making it private again removes the public copy and keeps the private versions.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shared_playlist_is_published_and_unpublished() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let dir = tempfile::tempdir().unwrap();
    let n = node(dir.path(), "share");
    let app = router(n.clone());
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    n.set_sync(Some(sync.clone()));
    let (_, pl) = call(
        &app,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "For everyone",
            "uris": ["https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862"]
        })),
    )
    .await;
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    let (st, d) = call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{d}");
    assert_eq!(d["summary"]["visibility"], "public");
    let r = sync.sync(&n.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let heads = |root| {
        let homeserver = homeserver.clone();
        let z32 = z32.clone();
        let sync = sync.clone();
        async move {
            homeserver
                .v1_heads(
                    &z32,
                    root,
                    v1::SOCIAL_NAMESPACE,
                    Some(sync.session()),
                    pm_pubky::homeserver::ListBounds::OWNER,
                )
                .await
                .unwrap()
                .0
        }
    };
    let public = heads(v1::Root::Pub).await;
    let private = heads(v1::Root::Priv).await;
    assert_eq!(public.len(), 1, "{public:?}");
    assert_eq!(public[&id].edit_id, private[&id].edit_id, "the same version");
    assert_eq!(
        public[&id].path,
        format!("/pub/social/v1/posts/{id}/{}.json", public[&id].edit_id)
    );
    // Anyone can read it: no session
    let body: serde_json::Value = serde_json::from_slice(
        &homeserver
            .get_bytes(&z32, &public[&id].path, Visibility::Public, None)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["kind"], "collection");

    // Private again
    call(
        &app,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": false})),
    )
    .await;
    let r = sync.sync(&n.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert!(heads(v1::Root::Pub).await.is_empty(), "the public copy is gone");
    assert_eq!(
        heads(v1::Root::Priv).await[&id].versions.len(),
        2,
        "private versions stay (shared, then private again)"
    );
}

/// Someone else's shared playlist: another node (not signed in) lists it, opens it with where
/// each song plays, and saves a private copy that keeps the pins and the order.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_node_opens_and_copies_a_shared_playlist() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let key = z32.strip_prefix("pubky").unwrap_or(&z32).to_string();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let dir = tempfile::tempdir().unwrap();

    // The author shares a playlist with one pinned song and its own order
    let a = node(dir.path(), "author");
    let app_a = router(a.clone());
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    a.set_sync(Some(sync.clone()));
    let (_, pl) = call(
        &app_a,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Mixtape",
            "uris": [
                "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862",
                "https://musicbrainz.org/isrc/USQX91300108"
            ],
            "sources": [{"service": "tidal", "uri": "https://tidal.com/track/20115557"}, null]
        })),
    )
    .await;
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    call(
        &app_a,
        "PUT",
        &format!("/v1/playlists/{id}/order"),
        Some(serde_json::json!({"order": ["tidal", "library"]})),
    )
    .await;
    call(
        &app_a,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": true})),
    )
    .await;
    let r = sync.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);

    // Another node, with no Pubky session at all
    let b = node(dir.path(), "listener");
    let app_b = router(b.clone());
    let link = format!("pubky://{key}/pub/social/v1/posts/{id}");
    let (st, t) = call(
        &app_b,
        "GET",
        &format!(
            "/v1/shared/resolve?link={}",
            link.replace(':', "%3A").replace('/', "%2F")
        ),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{t}");
    assert_eq!(t["id"], id.as_str());
    let (st, list) = call(&app_b, "GET", &format!("/v1/shared/{key}/playlists"), None).await;
    assert_eq!(st, StatusCode::OK, "{list}");
    assert_eq!(list[0]["name"], "Mixtape");
    assert_eq!(list[0]["items"], 2);
    let (st, one) = call(&app_b, "GET", &format!("/v1/shared/{key}/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::OK, "{one}");
    assert_eq!(one["play_from"]["items"].as_array().unwrap().len(), 2);
    assert_eq!(one["play_from"]["items"][0]["pin"]["service"], "tidal");
    // Every item's kind, in the same order (review of #155, M4: a web page shows as its card)
    assert_eq!(one["entries"].as_array().map(Vec::len), Some(2), "{one}");
    assert_eq!(one["entries"][0]["kind"], "track", "{one}");
    assert_eq!(one["play_from"]["own_order"], true);
    let (st, copy) = call(
        &app_b,
        "POST",
        &format!("/v1/shared/{key}/playlists/{id}/copy"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{copy}");
    assert_eq!(copy["summary"]["visibility"], "private");
    assert_eq!(
        copy["playlist"]["items"][0]["source"]["uri"],
        "https://tidal.com/track/20115557"
    );
    assert_eq!(
        copy["playlist"]["source_order"],
        serde_json::json!(["tidal", "qobuz", "library", "spotify", "jamendo"])
    );
    // A private playlist is not readable
    call(
        &app_a,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": false})),
    )
    .await;
    sync.sync(&a.library).await.unwrap();
    let (st, _) = call(&app_b, "GET", &format!("/v1/shared/{key}/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

/// Long playlists (owner, 2026-10-21): a 300-song playlist is a v1 collection like any other.
/// It syncs, edits, reads back on another node, publishes, and opens from a node with no session.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_long_playlist_is_a_collection_too() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let key = z32.strip_prefix("pubky").unwrap_or(&z32).to_string();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let dir = tempfile::tempdir().unwrap();
    let a = node(dir.path(), "long-a");
    let app_a = router(a.clone());
    let sync_a = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    a.set_sync(Some(sync_a.clone()));
    let uris: Vec<String> = (0..300)
        .map(|i| format!("https://musicbrainz.org/isrc/USQX9130{i:04}"))
        .collect();
    let (st, pl) = call(
        &app_a,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({"name": "All of it", "uris": uris})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    let id = pl["summary"]["id"].as_str().unwrap().to_string();
    let r = sync_a.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty() && r.notes.is_empty(), "{r:?}");
    // An edit is a second version
    let mut more = uris.clone();
    more.push("https://musicbrainz.org/isrc/USQX91309999".into());
    call(
        &app_a,
        "PUT",
        &format!("/v1/playlists/{id}"),
        Some(serde_json::json!({"uris": more})),
    )
    .await;
    call(
        &app_a,
        "PUT",
        &format!("/v1/playlists/{id}/visibility"),
        Some(serde_json::json!({"public": true})),
    )
    .await;
    let r = sync_a.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let heads = homeserver
        .v1_heads(
            &z32,
            v1::Root::Priv,
            v1::SOCIAL_NAMESPACE,
            Some(sync_a.session()),
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    assert_eq!(heads[&id].versions.len(), 2, "{heads:?}");

    // Node B with the same account reads all 301 songs back
    let session_b = signer
        .signin_blocking(ClientId::new("pm-api-test-b").unwrap())
        .await
        .unwrap();
    let b = node(dir.path(), "long-b");
    let app_b = router(b.clone());
    let sync_b = Arc::new(PubkySync::from_session(homeserver.clone(), session_b));
    b.set_sync(Some(sync_b.clone()));
    sync_b.sync(&b.library).await.unwrap();
    let (st, back) = call(&app_b, "GET", &format!("/v1/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::OK, "{back}");
    assert_eq!(back["playlist"]["items"].as_array().unwrap().len(), 301);

    // And anyone can open the shared copy
    let c = node(dir.path(), "long-c");
    let app_c = router(c.clone());
    let (st, one) = call(&app_c, "GET", &format!("/v1/shared/{key}/playlists/{id}"), None).await;
    assert_eq!(st, StatusCode::OK, "{one}");
    assert_eq!(one["summary"]["items"], 301);
}

/// Copying an album to the homeserver's private storage (bulk upload): a dry run says how much,
/// the job reports progress, and a second run sends nothing again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_album_is_copied_to_the_homeserver_once() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../pm-audio/tests/fixtures");
    for f in ["14_wasted_bits.flac", "60_mono_audio.flac"] {
        std::fs::copy(fixtures.join(f), music.join(f)).unwrap();
    }
    let n = node(dir.path(), "upload");
    let app = router(n.clone());
    n.set_sync(Some(Arc::new(PubkySync::from_session(
        homeserver.clone(),
        session,
    ))));
    let (st, r) = call(
        &app,
        "POST",
        "/v1/library/folders",
        Some(serde_json::json!({"path": music})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    let mut ids = Vec::new();
    for _ in 0..200 {
        let (_, t) = call(&app, "GET", "/v1/library/tracks?limit=10", None).await;
        ids = t["tracks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["id"].as_i64().unwrap())
            .collect();
        if ids.len() == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(ids.len(), 2);
    let (_, plan) = call(
        &app,
        "POST",
        "/v1/pubky/files/upload",
        Some(serde_json::json!({"track_ids": ids, "dry_run": true})),
    )
    .await;
    assert_eq!(plan["total"], 2);
    assert!(plan["bytes_total"].as_u64().unwrap() > 1000);
    let run = |expect_done: u64, expect_skipped: u64| {
        let app = app.clone();
        let ids = ids.clone();
        async move {
            let (st, job) = call(
                &app,
                "POST",
                "/v1/pubky/files/upload",
                Some(serde_json::json!({"track_ids": ids})),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{job}");
            let id = job["id"].as_str().unwrap().to_string();
            let mut last = serde_json::Value::Null;
            for _ in 0..400 {
                let (_, p) = call(&app, "GET", &format!("/v1/pubky/files/upload/{id}"), None).await;
                last = p;
                if last["finished"] == true {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            assert_eq!(last["finished"], true, "{last}");
            assert_eq!(
                (
                    last["done"].as_u64(),
                    last["skipped"].as_u64(),
                    last["failed"].as_u64()
                ),
                (Some(expect_done), Some(expect_skipped), Some(0)),
                "{last}"
            );
            assert_eq!(last["bytes_done"], last["bytes_total"]);
        }
    };
    run(2, 0).await;
    run(0, 2).await;
    let (_, files) = call(&app, "GET", "/v1/pubky/files", None).await;
    assert_eq!(files.as_array().unwrap().len(), 2, "{files}");
    assert!(files[0]["path"]
        .as_str()
        .unwrap()
        .starts_with("/priv/pubky.music/files/"));
}

/// A big change goes out in bounded batches (steward next-3: no request storm): 450 favourites
/// take three passes of at most 200 writes, each marking what landed, and a later sync downloads
/// none of them again. A fresh node still pulls all 450.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn many_favourites_sync_in_batches() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let dir = tempfile::tempdir().unwrap();
    let n = node(dir.path(), "n");
    {
        let lib = n.library.lock().unwrap();
        for i in 0..450u32 {
            let uri = pm_model::MusicUri::parse(&format!(
                "https://musicbrainz.org/recording/00000000-0000-4000-8000-{i:012}"
            ))
            .unwrap();
            lib.add_bookmark(
                &pm_pubky::Bookmark::id_for(&uri),
                &uri.to_url(),
                1_700_000_000_000_000 + i as i64,
            )
            .unwrap();
        }
    }
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    let mut passes = Vec::new();
    loop {
        let r = sync.sync(&n.library).await.unwrap();
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        assert!(r.pushed <= pm_api::sync::WRITES_PER_PASS, "{r:?}");
        passes.push((r.pushed, r.pending));
        if r.pending == 0 {
            break;
        }
        assert!(passes.len() < 5, "{passes:?}");
    }
    assert_eq!(passes, vec![(200, 250), (200, 50), (50, 0)]);
    let r = sync.sync(&n.library).await.unwrap();
    assert_eq!((r.pushed, r.pulled, r.pending), (0, 0, 0), "{r:?}");

    let fresh = node(dir.path(), "fresh");
    let r = sync.sync(&fresh.library).await.unwrap();
    assert_eq!(r.pulled, 450, "{r:?}");
    assert_eq!(fresh.library.lock().unwrap().list_bookmarks().unwrap().len(), 450);
}

/// One Pubky client for the node's lifetime (STEWARD-FIX-pubky-signin-speed.md): the node builds
/// one client however many calls use it, and a first sync of many objects fetches them in
/// batches. Prints how long the first sync of 120 favourites and 40 playlists took.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_client_and_a_batched_first_sync() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let secret = pm_pubky::homeserver::export_session_secret(&session)
        .await
        .unwrap();

    // A first node writes what the owner has on their homeserver
    let dir = tempfile::tempdir().unwrap();
    let a = node(dir.path(), "a");
    {
        let lib = a.library.lock().unwrap();
        for i in 0..120u32 {
            let uri = pm_model::MusicUri::parse(&format!(
                "https://musicbrainz.org/recording/00000000-0000-4000-8000-{i:012}"
            ))
            .unwrap();
            lib.add_bookmark(
                &pm_pubky::Bookmark::id_for(&uri),
                &uri.to_url(),
                1_700_000_000_000_000 + i as i64,
            )
            .unwrap();
        }
    }
    let app_a = router(a.clone());
    for i in 0..40u32 {
        let (st, _) = call(
            &app_a,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": format!("Mix {i}"), "uris": ["https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69"]})),
        )
        .await;
        assert!(st.is_success());
    }
    let sa = Arc::new(PubkySync::from_session(
        NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet),
        session,
    ));
    loop {
        let r = sa.sync(&a.library).await.unwrap();
        if r.pending == 0 {
            break;
        }
    }

    // A fresh node signs in with that session: one client, however many calls
    let b = node(dir.path(), "b");
    let before = pm_pubky::homeserver::clients_built();
    for _ in 0..10 {
        b.homeserver().unwrap();
    }
    let sync = Arc::new(
        PubkySync::connect_with(b.homeserver().unwrap(), &secret)
            .await
            .unwrap(),
    );
    let started = std::time::Instant::now();
    let r = sync.sync(&b.library).await.unwrap();
    let ms = started.elapsed().as_millis();
    let (st, _) = call(
        &router(b.clone()),
        "GET",
        &format!("/v1/shared/{}/playlists", sync.z32()),
        None,
    )
    .await;
    assert!(st.is_success() || st == StatusCode::NOT_FOUND, "{st}");
    assert_eq!(
        pm_pubky::homeserver::clients_built() - before,
        1,
        "one Pubky client for the node"
    );
    assert!(r.pulled >= 160, "{r:?}");
    eprintln!(
        "first sync of 120 favourites and 40 playlists: {ms} ms ({} pulled)",
        r.pulled
    );
}

/// A copy to the homeserver must not hold up the rest of the node (owner, 2026-10-22: an artist
/// page stayed on skeletons and a library FLAC did not play in the browser while 1.1 GB were
/// copied). While twenty 20 MB files go up, other calls answer quickly and a library file streams.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_job_does_not_hold_up_the_node() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music");
    std::fs::create_dir(&music).unwrap();
    for i in 0..20 {
        // About 20 MB each: two minutes of 44.1 kHz stereo, noise so nothing compresses it away
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 44_100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(music.join(format!("{i:02} big.wav")), spec).unwrap();
        let mut x: u32 = 12345 + i;
        for _ in 0..(44_100 * 2 * 118) {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            w.write_sample((x & 0xffff) as u16 as i16).unwrap();
        }
        w.finalize().unwrap();
    }
    let mut settings_node = node(dir.path(), "n");
    let _ = &mut settings_node;
    let n = settings_node;
    let app = router(n.clone());
    let (st, _) = call(
        &app,
        "POST",
        "/v1/library/folders",
        Some(serde_json::json!({"path": music})),
    )
    .await;
    assert!(st.is_success(), "{st}");
    for _ in 0..200 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        if !n.is_scanning() {
            break;
        }
    }
    n.set_sync(Some(Arc::new(PubkySync::from_session(
        NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet),
        session,
    ))));
    // Paced (the default is 2.5 MB/s): here 40 MB/s so the test stays short
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/node/settings",
        Some(serde_json::json!({"copy_rate": 40_000_000})),
    )
    .await;
    assert!(st.is_success());
    let copy_started = std::time::Instant::now();
    let (st, job) = call(
        &app,
        "POST",
        "/v1/pubky/files/upload",
        Some(serde_json::json!({"all": true})),
    )
    .await;
    assert!(st.is_success(), "{st}: {job}");
    let id = job["id"].as_str().unwrap().to_string();

    // While it runs: the API and a library file answer quickly
    let mut slowest = 0u128;
    let mut rounds = 0;
    loop {
        let (_, p) = call(&app, "GET", &format!("/v1/pubky/files/upload/{id}"), None).await;
        if p["finished"].as_bool().unwrap_or(false) {
            break;
        }
        for path in [
            "/v1/info",
            "/v1/library/home",
            "/v1/library/albums?limit=60",
            "/v1/library/tracks?limit=50",
            "/v1/health",
        ] {
            let t = std::time::Instant::now();
            let (st, _) = call(&app, "GET", path, None).await;
            assert!(st.is_success(), "{path}: {st}");
            slowest = slowest.max(t.elapsed().as_millis());
        }
        // The browser player's request: the first megabyte of a library file
        let t = std::time::Instant::now();
        let req = Request::builder()
            .uri("/v1/library/tracks/1/file")
            .header("range", "bytes=0-1048575")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert!(resp.status().is_success(), "{}", resp.status());
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert!(!body.is_empty());
        slowest = slowest.max(t.elapsed().as_millis());
        rounds += 1;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    let (_, p) = call(&app, "GET", &format!("/v1/pubky/files/upload/{id}"), None).await;
    let secs = copy_started.elapsed().as_secs_f64();
    eprintln!("copy: {} done, {} failed in {secs:.1} s; {rounds} rounds of calls while it ran, slowest {slowest} ms", p["done"], p["failed"]);
    assert!(
        secs >= 9.0,
        "400 MB at 40 MB/s takes at least 10 s, not {secs:.1} s: the pace was not kept"
    );
    assert!(rounds > 0, "the copy ended before anything was measured");
    assert!(slowest < 1000, "a call waited {slowest} ms during the copy");
}

/// Steward fix-mirror: a paced (streamed) upload lands whole, and the listing reports its size.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_paced_upload_lands_whole() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let sync = PubkySync::from_session(
        NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet),
        session,
    );
    let bytes: Vec<u8> = (0..300_000u32).map(|i| (i * 7 % 251) as u8).collect();
    let path = "/priv/pubky.music/files/0123456789abcdef-paced.flac";
    sync.upload_private_paced(path, bytes.clone(), Some(1_000_000))
        .await
        .unwrap();
    let path2 = "/priv/pubky.music/files/0123456789abcdee-plain.flac";
    sync.upload_private(path2, bytes.clone()).await.unwrap();
    let files = sync.list_private_files().await.unwrap();
    eprintln!("{files:?}");
    let back = sync.download_private(path).await.unwrap();
    assert_eq!(
        back.len(),
        bytes.len(),
        "the paced upload came back {} bytes",
        back.len()
    );
    for f in &files {
        assert_eq!(f.size, Some(bytes.len() as u64), "{f:?}");
    }
}

/// Steward fix-mirror: "Bring files here" is a paced background job that only downloads what the
/// node lacks (matched by content hash), into a library folder under the files' own names; empty
/// and doubled-name uploads are left out and can be removed; copying brought files back never
/// doubles the name prefix.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bringing_files_here_skips_what_the_node_has() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let keypair = Keypair::random();
    let signer = pubky.signer(keypair.clone());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-test").unwrap())
        .await
        .unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let dir = tempfile::tempdir().unwrap();
    let music = dir.path().join("music-a");
    std::fs::create_dir(&music).unwrap();
    for i in 0..100u32 {
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 8000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(music.join(format!("{i:03} song.wav")), spec).unwrap();
        for k in 0..4000u32 {
            w.write_sample(((k * (i + 3)) % 2000) as i16).unwrap();
        }
        w.finalize().unwrap();
    }
    let wait_scan = |n: Arc<NodeState>| async move {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        for _ in 0..600 {
            if !n.is_scanning() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    };
    let wait_job = |app: axum::Router, id: String| async move {
        for _ in 0..2400 {
            let (_, p) = call(&app, "GET", &format!("/v1/pubky/files/jobs/{id}"), None).await;
            if p["finished"] == true {
                return p;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        panic!("the job did not finish");
    };

    // Node A copies its library up
    let a = node(dir.path(), "a");
    let app_a = router(a.clone());
    call(
        &app_a,
        "POST",
        "/v1/library/folders",
        Some(serde_json::json!({"path": music})),
    )
    .await;
    wait_scan(a.clone()).await;
    let sync_a = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    a.set_sync(Some(sync_a.clone()));
    let (st, job) = call(
        &app_a,
        "POST",
        "/v1/pubky/files/upload",
        Some(serde_json::json!({"all": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{job}");
    let done = wait_job(app_a.clone(), job["id"].as_str().unwrap().into()).await;
    assert_eq!(
        (done["done"].as_u64(), done["failed"].as_u64()),
        (Some(100), Some(0)),
        "{done}"
    );

    // A broken upload and a doubled name, as the NAS had
    let listed = sync_a.list_private_files().await.unwrap();
    let one = listed[0].name().to_string();
    let (h, _) = pm_api::files::split_remote_name(&one).unwrap();
    let doubled = format!("{}{h}-{one}", pm_pubky::homeserver::PRIVATE_FILES_DIR);
    let bytes = sync_a.download_private(&listed[0].path).await.unwrap();
    sync_a.upload_private(&doubled, bytes).await.unwrap();
    let empty = format!(
        "{}0000000000000000-empty.wav",
        pm_pubky::homeserver::PRIVATE_FILES_DIR
    );
    sync_a.upload_private(&empty, Vec::new()).await.unwrap();

    // Node A has every file already: nothing to bring
    let (_, plan) = call(
        &app_a,
        "POST",
        "/v1/pubky/files/mirror",
        Some(serde_json::json!({"dry_run": true})),
    )
    .await;
    assert_eq!(
        (
            plan["total"].as_u64(),
            plan["skipped"].as_u64(),
            plan["broken"].as_u64()
        ),
        (Some(0), Some(100), Some(2)),
        "{plan}"
    );
    assert!(
        plan["dest"]
            .as_str()
            .unwrap()
            .ends_with("music-a/From homeserver"),
        "{plan}"
    );
    let (_, files) = call(
        &app_a,
        "DELETE",
        "/v1/pubky/files",
        Some(serde_json::json!({"paths": [doubled, empty]})),
    )
    .await;
    assert_eq!(files.as_array().unwrap().len(), 100, "{files}");

    // Node B (same account, empty library folder) brings all 100 as a paced job with progress
    let signer_b = pubky.signer(keypair.clone());
    let session_b = signer_b
        .signin_blocking(ClientId::new("pm-api-test-b").unwrap())
        .await
        .unwrap();
    let b = node(dir.path(), "b");
    let app_b = router(b.clone());
    let music_b = dir.path().join("music-b");
    std::fs::create_dir(&music_b).unwrap();
    call(
        &app_b,
        "POST",
        "/v1/library/folders",
        Some(serde_json::json!({"path": music_b})),
    )
    .await;
    wait_scan(b.clone()).await;
    b.set_sync(Some(Arc::new(PubkySync::from_session(
        homeserver.clone(),
        session_b,
    ))));
    // 100 × 8 KB at 400 KB/s: about two seconds
    call(
        &app_b,
        "PUT",
        "/v1/node/settings",
        Some(serde_json::json!({"copy_rate": 400_000})),
    )
    .await;
    let (_, plan) = call(
        &app_b,
        "POST",
        "/v1/pubky/files/mirror",
        Some(serde_json::json!({"dry_run": true})),
    )
    .await;
    assert_eq!(
        (plan["total"].as_u64(), plan["skipped"].as_u64()),
        (Some(100), Some(0)),
        "{plan}"
    );
    let started = std::time::Instant::now();
    let (st, job) = call(
        &app_b,
        "POST",
        "/v1/pubky/files/mirror",
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{job}");
    assert!(
        started.elapsed().as_millis() < 3000,
        "the request waited for the downloads"
    );
    let id = job["id"].as_str().unwrap().to_string();
    let mut midway = false;
    let last = loop {
        let (_, jobs) = call(&app_b, "GET", "/v1/pubky/files/jobs", None).await;
        let p = jobs["current"].clone();
        if p.is_null() {
            let (_, p) = call(&app_b, "GET", &format!("/v1/pubky/files/jobs/{id}"), None).await;
            break p;
        }
        let d = p["done"].as_u64().unwrap();
        if d > 0 && d < 100 && p["bytes_done"].as_u64().unwrap() > 0 {
            midway = true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    };
    assert!(midway, "no progress was seen while the job ran");
    assert_eq!(
        (last["done"].as_u64(), last["failed"].as_u64()),
        (Some(100), Some(0)),
        "{last}"
    );
    let secs = started.elapsed().as_secs_f64();
    assert!(secs >= 1.5, "the download pace was not kept ({secs:.1} s)");
    let into = music_b.join("From homeserver");
    assert!(into.join("000_song.wav").is_file());
    assert_eq!(
        std::fs::read_dir(&into).unwrap().count(),
        100,
        "no partial files left"
    );
    wait_scan(b.clone()).await;
    let mut tracks = 0;
    for _ in 0..100 {
        let (_, t) = call(&app_b, "GET", "/v1/library/tracks?limit=200", None).await;
        tracks = t["tracks"].as_array().unwrap().len();
        if tracks == 100 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(tracks, 100, "the brought files were not added to the library");

    // Again: nothing left to bring
    let (_, again) = call(
        &app_b,
        "POST",
        "/v1/pubky/files/mirror",
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(
        (
            again["total"].as_u64(),
            again["skipped"].as_u64(),
            again["finished"].as_bool()
        ),
        (Some(0), Some(100), Some(true)),
        "{again}"
    );

    // Copying B's library (the brought files) back adds nothing and doubles no names
    let (_, job) = call(
        &app_b,
        "POST",
        "/v1/pubky/files/upload",
        Some(serde_json::json!({"all": true})),
    )
    .await;
    let done = wait_job(app_b.clone(), job["id"].as_str().unwrap().into()).await;
    assert_eq!(
        (done["done"].as_u64(), done["skipped"].as_u64()),
        (Some(0), Some(100)),
        "{done}"
    );
    let names: Vec<String> = sync_a
        .list_private_files()
        .await
        .unwrap()
        .iter()
        .map(|f| f.name().to_string())
        .collect();
    assert_eq!(names.len(), 100, "{names:?}");
}

/// A0: `/priv/pubky.music/settings.json` never carries a sign-in. A copy an older node wrote with
/// the TIDAL session in it loses it on the next backup, and a restore ignores it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_settings_copy_never_carries_a_sign_in() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new("pm-api-settings").unwrap())
        .await
        .unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    // A fake session, put together at run time so secret scanners don't read the test as a leak
    let token = format!(
        "{{\"{}\":\"old-a\",\"{}\":\"old-r\"}}",
        ["access", "token"].join("_"),
        ["refresh", "token"].join("_")
    );
    let mut old = serde_json::Map::new();
    old.insert(
        ["tidal", "user"].join("."),
        serde_json::Value::String(token.clone()),
    );
    old.insert("smart.0035WKVKQDHSM".into(), "{\"name\":\"x\"}".into());
    // What an older node wrote
    homeserver
        .write_node_settings(
            &session,
            &serde_json::json!({
                "version": 1, "saved_at": 1, "node": "old", "contact": "", "folders": [],
                "settings": old
            }),
        )
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    // A fresh node restores the owner's settings, not the sign-in
    let n = node(dir.path(), "fresh");
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    n.set_sync(Some(sync.clone()));
    let r = sync.restore_settings(&n, false).await.unwrap().unwrap();
    assert_eq!(r.settings, 1, "{r:?}");
    {
        let lib = n.library.lock().unwrap();
        assert!(lib.get_setting("smart.0035WKVKQDHSM").unwrap().is_some());
        assert_eq!(lib.get_setting("tidal.user").unwrap(), None);
        // Signed in to TIDAL on this node: still never copied
        lib.set_setting("tidal.user", &token).unwrap();
    }
    sync.backup_settings(&n).await.expect("backed up");
    let copy = homeserver
        .read_node_settings(sync.session())
        .await
        .unwrap()
        .unwrap();
    let text = copy.to_string();
    assert!(
        !text.contains("old-refresh") && !text.contains("tidal.user"),
        "{text}"
    );
    assert!(copy["settings"]["smart.0035WKVKQDHSM"].is_string(), "{text}");
}

// ---- social specs v1 for music (STEWARD-SOCIAL-V1-MUSIC.md Part A) ----

/// A new identity on the testnet: its session, its key (plain z32, `.z32()`) and its bare key.
async fn identity(pubky: &Pubky, client: &str) -> (pubky::PubkySession, String, String) {
    let signer = pubky.signer(Keypair::random());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session = signer
        .signin_blocking(ClientId::new(client).unwrap())
        .await
        .unwrap();
    let z32 = session.public_key().z32();
    let raw = z32.strip_prefix("pubky").unwrap_or(&z32).to_string();
    (session, z32, raw)
}

/// A collection with songs, an album, an artist and a post, in a grid, made public: the private
/// draft stays and the public copy is added (then removed when private again). Another person's
/// node finds it among many newer notes, opens it, duplicates it (the original recorded) and
/// bookmarks it, and a fresh node of the owner recovers it public, with its layout.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_collection_is_shared_found_duplicated_and_bookmarked() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, z32, raw) = identity(&pubky, "pm-api-collections").await;
    let dir = tempfile::tempdir().unwrap();
    let a = node(dir.path(), "a");
    let app_a = router(a.clone());
    let song = "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862";
    let album = "https://musicbrainz.org/release/1b021cc5-ab1f-4a96-8a4b-a1a9a5e4bd0a";
    let artist = "https://musicbrainz.org/artist/056e4f3e-d505-4dad-8ec1-d04f521cbb56";
    let post = format!("pubky://{raw}/pub/social/v1/posts/0033SCZXVEPNG");
    let (st, c) = call(
        &app_a,
        "POST",
        "/v1/collections",
        Some(serde_json::json!({
            "name": "Shelf", "uris": [song, album, artist, post], "layout": "grid", "public": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{c}");
    let id = c["summary"]["id"].as_str().unwrap().to_string();
    let sync_a = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    a.set_sync(Some(sync_a.clone()));
    let r = sync_a.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let heads = |root| {
        let hs = homeserver.clone();
        let (z32, session) = (z32.clone(), sync_a.session().clone());
        async move {
            let session = (root == v1::Root::Priv).then_some(session);
            hs.v1_heads(
                &z32,
                root,
                v1::SOCIAL_NAMESPACE,
                session.as_ref(),
                pm_pubky::homeserver::ListBounds::OWNER,
            )
            .await
            .unwrap()
            .0
        }
    };
    let (private, public) = (heads(v1::Root::Priv).await, heads(v1::Root::Pub).await);
    assert!(private.contains_key(&id), "the private draft");
    let body: serde_json::Value = serde_json::from_slice(
        &homeserver
            .get_bytes(&z32, &public[&id].path, Visibility::Public, None)
            .await
            .unwrap(),
    )
    .unwrap();
    let content: serde_json::Value = serde_json::from_str(body["content"].as_str().unwrap()).unwrap();
    assert_eq!(content["layout"], "grid");
    assert_eq!(content["items"].as_array().unwrap().len(), 4);
    assert!(
        content["items"][0]["ext"]["music"]["added_at"].as_i64().unwrap() > 946_684_800_000_000,
        "microseconds"
    );

    // Sixty newer notes: the collection is still found (filtered by kind before the cap)
    for k in 0..60 {
        let note = pubky_social_specs::PubkySocialPost::new(
            format!("note {k}"),
            pubky_social_specs::PubkySocialPostKind::Note,
            None,
            None,
            Vec::new(),
        );
        let nid = v1::id_of(pm_pubky::ids::now_micros() + k);
        homeserver
            .write_object(
                sync_a.session(),
                &pubky_social_specs::PubkySocialPost::create_path_in(v1::Root::Pub, &nid, &nid, None),
                &note,
            )
            .await
            .unwrap();
    }
    let (session_b, _, _) = identity(&pubky, "pm-api-collections-b").await;
    let b = node(dir.path(), "b");
    let app_b = router(b.clone());
    let sync_b = Arc::new(PubkySync::from_session(homeserver.clone(), session_b));
    b.set_sync(Some(sync_b.clone()));
    let (st, list) = call(&app_b, "GET", &format!("/v1/shared/{raw}/collections"), None).await;
    assert_eq!(st, StatusCode::OK, "{list}");
    assert_eq!(list.as_array().unwrap().len(), 1, "{list}");
    assert_eq!(list[0]["layout"], "grid");
    assert_eq!(list[0]["tracks_only"], false);
    let (_, one) = call(&app_b, "GET", &format!("/v1/shared/{raw}/collections/{id}"), None).await;
    let kinds: Vec<&str> = one["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["track", "album", "artist", "post"]);
    // Duplicate: a collection of B's own that names the original
    let (st, d) = call(
        &app_b,
        "POST",
        &format!("/v1/shared/{raw}/collections/{id}/duplicate"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{d}");
    let link = format!("pubky://{raw}/pub/social/v1/posts/{id}");
    assert_eq!(d["playlist"]["original"], link);
    assert_eq!(d["summary"]["layout"], "grid");
    assert_eq!(d["summary"]["visibility"], "private");
    // Bookmark: the original itself, by its link, as a social v1 bookmark
    let (st, _) = call(
        &app_b,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": link})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let r = sync_b.sync(&b.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let marks = homeserver.read_v1_bookmarks(sync_b.session()).await.unwrap();
    assert_eq!(
        marks.iter().map(|m| m.1.as_str()).collect::<Vec<_>>(),
        [link.as_str()]
    );

    // A fresh node of the owner recovers it: public, in a grid, all four items
    let fresh = node(dir.path(), "fresh");
    let sync_f = Arc::new(PubkySync::from_session(
        homeserver.clone(),
        sync_a.session().clone(),
    ));
    let r = sync_f.sync(&fresh.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let (_, got) = call(
        &router(fresh.clone()),
        "GET",
        &format!("/v1/collections/{id}"),
        None,
    )
    .await;
    assert_eq!(got["summary"]["visibility"], "public", "{got}");
    assert_eq!(got["summary"]["layout"], "grid");
    assert_eq!(got["entries"].as_array().unwrap().len(), 4);

    // Private again: the public copy goes, the draft stays
    call(
        &app_a,
        "PUT",
        &format!("/v1/collections/{id}/visibility"),
        Some(serde_json::json!({"public": false})),
    )
    .await;
    let r = sync_a.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert!(!heads(v1::Root::Pub).await.contains_key(&id));
    assert!(heads(v1::Root::Priv).await.contains_key(&id));
}

/// Listens land where the history setting says: `/priv/music/v1/posts/` (the default), then
/// `/pub/` once public; moving the history moves them; a fresh node pulls them; deleting the
/// history deletes them, and a listen another node wrote before that is deleted when found.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_listen_history_lands_where_the_setting_says() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, z32, _) = identity(&pubky, "pm-api-listens").await;
    let dir = tempfile::tempdir().unwrap();
    let a = node(dir.path(), "a");
    let app = router(a.clone());
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    a.set_sync(Some(sync.clone()));
    let play = serde_json::json!({"track": {"title": "x", "uri": "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862"}, "source": "tidal"});
    let listens = |root| {
        let hs = homeserver.clone();
        let (z32, session) = (z32.clone(), sync.session().clone());
        async move {
            let session = (root == v1::Root::Priv).then_some(session);
            hs.v1_heads(
                &z32,
                root,
                "music",
                session.as_ref(),
                pm_pubky::homeserver::ListBounds::OWNER,
            )
            .await
            .unwrap()
            .0
        }
    };
    let (_, r) = call(&app, "POST", "/v1/activity", Some(play.clone())).await;
    let first = r["id"].as_str().unwrap().to_string();
    let r = sync.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert!(listens(v1::Root::Priv).await.contains_key(&first));
    // The listen's own content: played_at in microseconds, the source's spec spelling
    let path = listens(v1::Root::Priv).await[&first].path.clone();
    let body: serde_json::Value = serde_json::from_slice(
        &homeserver
            .get_bytes(&z32, &path, Visibility::Private, Some(sync.session()))
            .await
            .unwrap(),
    )
    .unwrap();
    let content: serde_json::Value = serde_json::from_str(body["content"].as_str().unwrap()).unwrap();
    assert_eq!(body["kind"], "listen");
    // The id is when it was written; played_at when it played, in microseconds
    let (_, h) = call(&app, "GET", "/v1/me/listens", None).await;
    assert_eq!(content["played_at"], h["listens"][0]["played_at"]);
    assert!(content["played_at"].as_i64().unwrap() <= v1::micros_of(&first).unwrap());
    assert_eq!(content["source"]["service"], "tidal");

    call(
        &app,
        "PUT",
        "/v1/me/listens/settings",
        Some(serde_json::json!({"history": "public"})),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    let (_, r) = call(&app, "POST", "/v1/activity", Some(play.clone())).await;
    let second = r["id"].as_str().unwrap().to_string();
    sync.sync(&a.library).await.unwrap();
    assert!(listens(v1::Root::Pub).await.contains_key(&second));
    assert!(!listens(v1::Root::Priv).await.contains_key(&second));

    // Move the whole history public: the private copy goes
    call(
        &app,
        "POST",
        "/v1/me/listens/visibility",
        Some(serde_json::json!({"public": true})),
    )
    .await;
    let r = sync.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let (public, private) = (listens(v1::Root::Pub).await, listens(v1::Root::Priv).await);
    assert!(public.contains_key(&first) && public.contains_key(&second));
    assert!(!private.contains_key(&first));

    // A fresh node pulls the history
    let fresh = node(dir.path(), "fresh");
    let sync_f = Arc::new(PubkySync::from_session(
        homeserver.clone(),
        sync.session().clone(),
    ));
    let r = sync_f.sync(&fresh.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let (_, h) = call(&router(fresh.clone()), "GET", "/v1/me/listens", None).await;
    assert_eq!(h["listens"].as_array().unwrap().len(), 2, "{h}");
    // And another, that later only restores the settings copy
    let late = node(dir.path(), "late");
    let r = sync_f.sync(&late.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert!(h["listens"]
        .as_array()
        .unwrap()
        .iter()
        .all(|l| l["visibility"] == "public"));

    // Delete the history; then a listen the fresh node wrote earlier turns up: it goes too
    let older = pm_pubky::MusicPost::new(pm_pubky::MusicContent::Activity(pm_pubky::Activity::new(
        &pm_model::MusicUri::parse("https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862")
            .unwrap(),
        pm_pubky::ActivitySource::Local,
        None,
    )));
    let older_id = older.create_id();
    let (_, del) = call(&app, "DELETE", "/v1/me/listens", None).await;
    assert_eq!(del["deleted"], 2);
    let r = sync.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert!(listens(v1::Root::Pub).await.is_empty());
    let v1_post = v1::to_v1(&older.content).unwrap();
    let path = v1_post
        .version_path(
            &older_id,
            None,
            v1::Root::Priv,
            &v1::PubkyId::try_from(z32.as_str()).unwrap(),
        )
        .unwrap();
    homeserver
        .write_object(sync.session(), &path, &v1_post.to_json())
        .await
        .unwrap();
    let r = sync.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert!(listens(v1::Root::Priv).await.is_empty(), "deleted, not imported");
    let (_, h) = call(&app, "GET", "/v1/me/listens", None).await;
    assert!(h["listens"].as_array().unwrap().is_empty(), "{h}");

    // After the delete, another node imports old plays (ListenBrainz): written now, played a year
    // ago. A second node that has the delete time (from the settings copy) pulls it and keeps it
    sync.backup_settings(&a).await.expect("backed up");
    // Review of #192: a node that hasn't synced since backs its settings up: it adopts the
    // delete (its listens from before go) rather than writing over it; one that restores the
    // copy deletes its listens from before too
    let mine = |n: &Arc<NodeState>| {
        let n = n.clone();
        async move {
            let (_, h) = call(&router(n), "GET", "/v1/me/listens", None).await;
            h["listens"].as_array().unwrap().len()
        }
    };
    sync_f.backup_settings(&fresh).await.expect("backed up");
    assert_eq!(mine(&fresh).await, 0, "adopted on backup");
    sync_f.restore_settings(&late, false).await.unwrap().unwrap();
    assert_eq!(mine(&late).await, 0, "adopted on restore");
    let second = node(dir.path(), "second");
    let sync_2 = Arc::new(PubkySync::from_session(
        homeserver.clone(),
        sync.session().clone(),
    ));
    second.set_sync(Some(sync_2.clone()));
    sync_2.restore_settings(&second, false).await.unwrap().unwrap();
    assert!(
        second
            .library
            .lock()
            .unwrap()
            .get_setting("listens.cleared_before")
            .unwrap()
            .is_some(),
        "the second node knows when the history was deleted"
    );
    let mut imported = pm_pubky::Activity::new(
        &pm_model::MusicUri::parse("https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862")
            .unwrap(),
        pm_pubky::ActivitySource::Unknown,
        None,
    );
    imported.played_at -= 365 * 86_400_000_000;
    let imported_id = v1::id_of(pm_pubky::ids::now_micros());
    let v1_post = v1::to_v1(&pm_pubky::MusicContent::Activity(imported)).unwrap();
    let path = v1_post
        .version_path(
            &imported_id,
            None,
            v1::Root::Priv,
            &v1::PubkyId::try_from(z32.as_str()).unwrap(),
        )
        .unwrap();
    homeserver
        .write_object(sync.session(), &path, &v1_post.to_json())
        .await
        .unwrap();
    for (n, s) in [(&second, &sync_2), (&a, &sync)] {
        let r = s.sync(&n.library).await.unwrap();
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        let (_, h) = call(&router(n.clone()), "GET", "/v1/me/listens", None).await;
        assert_eq!(h["listens"].as_array().unwrap().len(), 1, "kept and pulled: {h}");
        assert_eq!(h["listens"][0]["id"], imported_id);
    }
    assert!(
        listens(v1::Root::Priv).await.contains_key(&imported_id),
        "still on the homeserver"
    );
}

/// Profiles read the social v1 profile first, then the older pubky.app one; following writes
/// both follows (v1 and, until Nexus indexes v1, pubky.app), and unfollowing removes both.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn profiles_and_follows_are_social_v1() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (me, my_z32, _) = identity(&pubky, "pm-api-follows").await;
    let (them, _, their_key) = identity(&pubky, "pm-api-follows-them").await;
    // Both profiles; v1 wins
    homeserver
        .write_object(
            &them,
            "/pub/social/v1/profile.json",
            &serde_json::json!({"name": "Vee One", "bio": "v1"}),
        )
        .await
        .unwrap();
    homeserver
        .write_object(
            &them,
            "/pub/pubky.app/profile.json",
            &serde_json::json!({"name": "Old Name"}),
        )
        .await
        .unwrap();

    // Local stand-in for Pinakes & Nexus so the test never queries mainnet servers
    use axum::{extract::Query, routing::get, Json, Router};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};

    let synced_ready = Arc::new(AtomicBool::new(false));
    let fol_ready = Arc::new(AtomicBool::new(false));
    let nexus_known = Arc::new(AtomicBool::new(false));
    let sr = synced_ready.clone();
    let fr = fol_ready.clone();
    let fr2 = fol_ready.clone();
    let nk = nexus_known.clone();
    let tk = their_key.clone();
    let mz = my_z32.clone();
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_port = mock_listener.local_addr().unwrap().port();
    let mock_app = Router::new()
        .route(
            "/v1/search",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let sr = sr.clone();
                let fr = fr.clone();
                let mz = mz.clone();
                async move {
                    if q.get("author").map(String::as_str) == Some(mz.as_str()) {
                        if sr.load(Ordering::SeqCst) {
                            return Json(serde_json::json!({
                                "items": [{
                                    "id": "s1",
                                    "uri": "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69",
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Synced Testnet Song"
                                }]
                            }));
                        }
                        return Json(serde_json::json!({"items": []}));
                    }
                    if q.get("reach").map(String::as_str) == Some("following")
                        && fr.load(Ordering::SeqCst)
                    {
                        return Json(serde_json::json!({
                            "items": [{
                                "id": "f1",
                                "uri": "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Followed Testnet Pick"
                            }]
                        }));
                    }
                    Json(serde_json::json!({"items": []}))
                }
            }),
        )
        .route("/nexus/v0/stream/posts", get(|| async { Json(serde_json::json!([])) }))
        .route(
            "/nexus/v0/user/{id}",
            get(move || {
                use axum::response::IntoResponse;
                let fr = fr2.clone();
                let nk = nk.clone();
                let tk = tk.clone();
                async move {
                    if !nk.load(Ordering::SeqCst) {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(serde_json::json!({"error": "User not found"})),
                        )
                            .into_response();
                    }
                    let cnt = if fr.load(Ordering::SeqCst) { 1 } else { 0 };
                    Json(serde_json::json!({
                        "details": {"id": tk, "name": "Them", "links": []},
                        "counts": {"followers": 0, "following": cnt}
                    }))
                    .into_response()
                }
            }),
        );
    tokio::spawn(async move { axum::serve(mock_listener, mock_app).await.unwrap() });

    let node_with_mock = |d: &std::path::Path, name: &str| {
        let db = d.join(format!("{name}.sqlite"));
        NodeState::new(
            NodeSettings {
                name: name.into(),
                version: "0".into(),
                db_path: db.clone(),
                scan_folders: vec![],
                art_dir: d.join("art"),
                mirror_dir: d.join("homeserver"),
                pipeline: PipelineConfig::default(),
                token: None,
                subsonic_user: "pubky".into(),
                pubky: pm_pubky::PmPubkyConfig {
                    network: pm_pubky::config::Network::Testnet,
                    pinakes_base: format!("http://127.0.0.1:{mock_port}"),
                    nexus_base: format!("http://127.0.0.1:{mock_port}/nexus"),
                    ..Default::default()
                },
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
        )
    };

    let dir = tempfile::tempdir().unwrap();
    let n = node_with_mock(dir.path(), "n");
    let app = router(n.clone());
    n.set_sync(Some(Arc::new(PubkySync::from_session(homeserver.clone(), me))));
    let (st, pg) = call(&app, "GET", &format!("/v1/profiles/{their_key}"), None).await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert_eq!(
        (pg["name"].as_str(), pg["bio"].as_str()),
        (Some("Vee One"), Some("v1"))
    );

    let (st, f) = call(&app, "PUT", &format!("/v1/profiles/{their_key}/follow"), None).await;
    assert_eq!(st, StatusCode::OK, "{f}");
    let v1_follows = homeserver
        .public_paths(&my_z32, "/pub/social/v1/follows/")
        .await
        .unwrap();
    assert_eq!(v1_follows, [format!("/pub/social/v1/follows/{their_key}.json")]);
    let old_follows = homeserver
        .public_paths(&my_z32, "/pub/pubky.app/follows/")
        .await
        .unwrap();
    assert_eq!(old_follows, [format!("/pub/pubky.app/follows/{their_key}")]);

    // Person page reads owner's own homeserver follow file when no contact is configured (`f N3`),
    // even when local follow note is expired/absent.
    n.library
        .lock()
        .unwrap()
        .delete_setting(&format!("profiles.follow.{my_z32}.{their_key}"))
        .unwrap();
    let (st, pg_hs_true) = call(&app, "GET", &format!("/v1/profiles/{their_key}"), None).await;
    assert_eq!(st, StatusCode::OK, "{pg_hs_true}");
    assert_ne!(
        pg_hs_true["follow_known"].as_bool(),
        Some(false),
        "Person page reads homeserver follow file when Nexus unavailable: {pg_hs_true}"
    );
    assert_eq!(
        pg_hs_true["following"].as_bool(),
        Some(true),
        "Person page reads homeserver follow file when Nexus unavailable: {pg_hs_true}"
    );

    let (st, _) = call(&app, "DELETE", &format!("/v1/profiles/{their_key}/follow"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(homeserver
        .public_paths(&my_z32, "/pub/social/v1/follows/")
        .await
        .unwrap()
        .is_empty());
    assert!(homeserver
        .public_paths(&my_z32, "/pub/pubky.app/follows/")
        .await
        .unwrap()
        .is_empty());
    n.library
        .lock()
        .unwrap()
        .delete_setting(&format!("profiles.follow.{my_z32}.{their_key}"))
        .unwrap();
    let (st, pg_hs_false) = call(&app, "GET", &format!("/v1/profiles/{their_key}"), None).await;
    assert_eq!(st, StatusCode::OK, "{pg_hs_false}");
    assert_ne!(
        pg_hs_false["follow_known"].as_bool(),
        Some(false),
        "Person page reports follow_known!=false, following=false once removed: {pg_hs_false}"
    );
    assert_eq!(
        pg_hs_false["following"].as_bool(),
        Some(false),
        "Person page reports follow_known=true, following=false once removed: {pg_hs_false}"
    );

    // Home cache invalidation via real `PubkySync::sync` (`t 2`) and Follow / Unfollow (`t 11`)
    {
        nexus_known.store(true, Ordering::SeqCst);
        let session_h = n.sync_handle().unwrap().session().clone();
        n.set_sync(None);
        let dir_h = tempfile::tempdir().unwrap();
        let nh = node_with_mock(dir_h.path(), "nh");
        let sync_h = Arc::new(PubkySync::from_session(homeserver.clone(), session_h.clone()));
        nh.set_sync(Some(sync_h.clone()));
        nh.set_contact("test@example.org").unwrap();
        let app_h = router(nh.clone());

        // Sync (`t 2`): prime `yours` and `tag`, write tag on homeserver, verify cache stays before sync, sync, see new row
        {
            let mbid = pm_model::Mbid::parse("b1a9c0e9-d987-4042-ae91-78d6a3267d69").unwrap();
            let track = pm_model::Track {
                id: None,
                title: "Synced Testnet Song".into(),
                artists: vec![pm_model::Artist {
                    id: None,
                    name: "Testnet Artist".into(),
                    mbid: None,
                }],
                album: None,
                track_no: None,
                disc_no: None,
                duration_ms: Some(5_000),
                file: pm_model::AudioFile {
                    path: dir_h.path().join("synced.flac"),
                    size_bytes: 1,
                    mtime_unix: 0,
                    container: "flac".into(),
                    format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    duration_ms: Some(5_000),
                },
                recording_mbid: Some(mbid),
                isrc: None,
                acoustid: None,
                canonical: Some((
                    pm_model::MusicUri::Recording { mbid },
                    pm_model::Confidence::TaggedMbid,
                )),
                replaygain_track_gain_db: None,
                replaygain_album_gain_db: None,
                genres: vec![],
            };
            nh.library.lock().unwrap().upsert_track(&track).unwrap();
        }
        let (st, y0) = call(&app_h, "GET", "/v1/home/yours", None).await;
        assert_eq!(st, StatusCode::OK, "{y0}");
        assert!(y0["items"].as_array().is_none_or(|a| a.is_empty()), "{y0}");
        let (st, t0) = call(&app_h, "GET", "/v1/home/tag?labels=dub&suggested=false", None).await;
        assert_eq!(st, StatusCode::OK, "{t0}");
        assert!(t0["items"].as_array().is_none_or(|a| a.is_empty()), "{t0}");

        let (tag_obj, _tag_id, tag_path) = v1::music_tag(
            "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69",
            "dub",
            pm_pubky::ids::now_micros(),
        )
        .unwrap();
        homeserver
            .write_object(&session_h, &tag_path, &tag_obj)
            .await
            .unwrap();
        synced_ready.store(true, Ordering::SeqCst);
        let (_, y_cached) = call(&app_h, "GET", "/v1/home/yours", None).await;
        assert!(
            y_cached["items"].as_array().is_none_or(|a| a.is_empty()),
            "cached yours row stays empty until PubkySync::sync runs: {y_cached}"
        );
        let (_, t_cached) = call(&app_h, "GET", "/v1/home/tag?labels=dub&suggested=false", None).await;
        assert!(
            t_cached["items"].as_array().is_none_or(|a| a.is_empty()),
            "cached tag row stays empty until PubkySync::sync runs: {t_cached}"
        );
        let rep = sync_h.sync(&nh.library).await.unwrap();
        assert!(rep.pulled > 0, "sync must pull the homeserver tag: {rep:?}");
        let (_, y1) = call(&app_h, "GET", "/v1/home/yours", None).await;
        assert_eq!(
            y1["items"][0]["title"], "Synced Testnet Song",
            "PubkySync::sync invalidated cached yours row: {y1}"
        );
        let (_, t1) = call(&app_h, "GET", "/v1/home/tag?labels=dub&suggested=false", None).await;
        assert_eq!(
            t1["items"][0]["title"], "Synced Testnet Song",
            "PubkySync::sync invalidated cached tag row: {t1}"
        );

        // Follow & Unfollow (`t 11`): prime `following`, follow, check row, unfollow, check row
        let (_, f0) = call(&app_h, "GET", "/v1/home/following", None).await;
        assert!(f0["items"].as_array().is_none_or(|a| a.is_empty()), "{f0}");
        fol_ready.store(true, Ordering::SeqCst);
        let (st, _) = call(&app_h, "PUT", &format!("/v1/profiles/{their_key}/follow"), None).await;
        assert_eq!(st, StatusCode::OK);
        let (_, f1) = call(&app_h, "GET", "/v1/home/following", None).await;
        assert_eq!(
            f1["items"][0]["title"], "Followed Testnet Pick",
            "follow invalidated following cache: {f1}"
        );
        fol_ready.store(false, Ordering::SeqCst);
        let (st, _) = call(
            &app_h,
            "DELETE",
            &format!("/v1/profiles/{their_key}/follow"),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (_, f2) = call(&app_h, "GET", "/v1/home/following", None).await;
        assert!(
            f2["items"].as_array().is_none_or(|a| a.is_empty()),
            "unfollow invalidated following cache: {f2}"
        );
    }
}

/// What pubky-social-migrator does with a person's `/pub/pubky.app/` objects: each to v1 with the
/// spec's transforms, nothing deleted, nothing that exists rewritten.
async fn run_migrator(
    homeserver: &NodeHomeserver,
    session: &pubky::PubkySession,
    z32: &str,
    raw: &str,
    legacy: &[(String, serde_json::Value)],
) {
    let mut ctx = pubky_social_specs::migrate::MigrationCtx::new(v1::PubkyId::try_from(raw).unwrap());
    for (path, body) in legacy {
        let m = ctx
            .migrate(path.trim_start_matches('/'), &serde_json::to_vec(body).unwrap())
            .unwrap();
        for (to, bytes) in m.writes {
            let to = format!("/{to}");
            let dir = &to[..to.rfind('/').unwrap() + 1];
            let exists = if to.starts_with("/pub/") {
                homeserver
                    .public_paths(z32, dir)
                    .await
                    .unwrap_or_default()
                    .contains(&to)
            } else {
                homeserver
                    .stat_private(session, &to)
                    .await
                    .ok()
                    .flatten()
                    .is_some()
            };
            if !exists {
                let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                homeserver.write_object(session, &to, &v).await.unwrap();
            }
        }
    }
}

/// pubky-social-migrator (npm) copies a person's `/pub/pubky.app/` tree to social v1 on their
/// first pubky.app visit and never deletes. Run here with the spec's own transforms against the
/// same homeserver as the node: a tag, a bookmark and a follow both write converge on one v1
/// file each, and the person's migrated pubky.app posts (one embeds a song) are neither fetched
/// as music nor imported.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_spec_migrator_and_the_node_converge() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    use pubky_app_specs::traits::HashId;
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, z32, raw) = identity(&pubky, "pm-api-migrator").await;
    let song = "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862";
    let followee = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
    // The pubky.app tree: a tag the node wrote before 2026-10-21, a bookmark and a post made in
    // pubky.app (the post embeds the song), a follow
    let tag = pubky_app_specs::PubkyAppTag::new(song.into(), "calm".into());
    let mark = pubky_app_specs::PubkyAppBookmark::new(song.into());
    let post = pubky_app_specs::PubkyAppPost::new(
        "listen to this".into(),
        pubky_app_specs::PubkyAppPostKind::Short,
        None,
        Some(pubky_app_specs::PubkyAppPostEmbed {
            kind: pubky_app_specs::PubkyAppPostKind::Link,
            uri: song.into(),
        }),
        None,
    );
    let post_id = v1::id_of(pm_pubky::ids::now_micros() - 1_000_000);
    let legacy: Vec<(String, serde_json::Value)> = vec![
        (
            format!("/pub/pubky.app/tags/{}", tag.create_id()),
            serde_json::to_value(&tag).unwrap(),
        ),
        (
            format!("/pub/pubky.app/bookmarks/{}", mark.create_id()),
            serde_json::to_value(&mark).unwrap(),
        ),
        (
            format!("/pub/pubky.app/posts/{post_id}"),
            serde_json::to_value(&post).unwrap(),
        ),
        (
            format!("/pub/pubky.app/follows/{followee}"),
            serde_json::json!({"created_at": 1_792_540_800_000_000_i64}),
        ),
    ];
    for (path, body) in &legacy {
        homeserver.write_object(&session, path, body).await.unwrap();
    }
    // The migrator first, then the node, then the migrator again (a second pubky.app visit)
    run_migrator(&homeserver, &session, &z32, &raw, &legacy).await;
    let dir = tempfile::tempdir().unwrap();
    let n = node(dir.path(), "n");
    let app = router(n.clone());
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session.clone()));
    n.set_sync(Some(sync.clone()));
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": song})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(&app, "PUT", &format!("/v1/profiles/{followee}/follow"), None).await;
    assert_eq!(st, StatusCode::OK);
    let r = sync.sync(&n.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    run_migrator(&homeserver, &session, &z32, &raw, &legacy).await;
    let r = sync.sync(&n.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);

    // One of each
    let tags = homeserver
        .public_paths(&z32, "/pub/social/v1/tags/")
        .await
        .unwrap();
    assert_eq!(tags, [format!("/pub/social/v1/tags/{}.json", tag.create_id())]);
    let marks = homeserver.read_v1_bookmarks(&session).await.unwrap();
    assert_eq!(marks.iter().map(|m| m.1.as_str()).collect::<Vec<_>>(), [song]);
    let follows = homeserver
        .public_paths(&z32, "/pub/social/v1/follows/")
        .await
        .unwrap();
    assert_eq!(follows, [format!("/pub/social/v1/follows/{followee}.json")]);
    let (_, mine) = call(&app, "GET", "/v1/tags", None).await;
    assert_eq!(mine["tags"].as_array().unwrap().len(), 1, "{mine}");
    let (_, b) = call(&app, "GET", "/v1/bookmarks", None).await;
    assert_eq!(b["uris"], serde_json::json!([song]));
    // The migrated pubky.app post is there, and it is not the node's: no review, no collection
    let public = homeserver
        .v1_heads(
            &z32,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    assert!(public.contains_key(&post_id), "the migrator wrote it");
    let (_, reviews) = call(&app, "GET", "/v1/reviews", None).await;
    assert!(reviews["reviews"].as_array().unwrap().is_empty(), "{reviews}");
    let (_, colls) = call(&app, "GET", "/v1/collections", None).await;
    assert!(colls.as_array().unwrap().is_empty(), "{colls}");
    assert!(n
        .library
        .lock()
        .unwrap()
        .get_music_post(&post_id)
        .unwrap()
        .is_none());
}

/// Comments (TASK-pinakes-social-ux.md B1): a comment on a song is a public social v1 note whose
/// `parent` is the song's URL; a reply's parent is the comment's post; the node shows its own new
/// comments before Nexus has them; deleting removes every version, and only your own.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_comment_is_a_note_with_the_song_as_parent() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, z32, raw) = identity(&pubky, "pm-api-comments").await;
    let dir = tempfile::tempdir().unwrap();
    let n = node(dir.path(), "n");
    let app = router(n.clone());
    n.set_sync(Some(Arc::new(PubkySync::from_session(
        homeserver.clone(),
        session,
    ))));
    let song = "https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862";
    let (st, c) = call(
        &app,
        "POST",
        "/v1/comments",
        Some(serde_json::json!({"uri": song, "content": "  What a bassline  "})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{c}");
    assert_eq!(
        (c["mine"].as_bool(), c["content"].as_str()),
        (Some(true), Some("What a bassline"))
    );
    let id = c["id"].as_str().unwrap().to_string();
    assert_eq!(c["post"], format!("pubky://{raw}/pub/social/v1/posts/{id}"));
    let read = |path: String| {
        let (hs, z32) = (homeserver.clone(), z32.clone());
        async move {
            let bytes = hs.get_bytes(&z32, &path, Visibility::Public, None).await.unwrap();
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()
        }
    };
    let body = read(format!("/pub/social/v1/posts/{id}/{id}.json")).await;
    assert_eq!(
        (&body["kind"], &body["parent"], &body["embed"]),
        (&"note".into(), &song.into(), &serde_json::Value::Null)
    );

    // A reply names the comment's post as its parent
    tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    let (st, r) = call(
        &app,
        "POST",
        "/v1/comments",
        Some(serde_json::json!({"reply_to": c["post"], "content": "Agreed"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let rid = r["id"].as_str().unwrap().to_string();
    let reply = read(format!("/pub/social/v1/posts/{rid}/{rid}.json")).await;
    assert_eq!(reply["parent"], c["post"]);

    // Before Nexus has indexed it (whether or not this node reaches one), the node shows its own
    let q = format!(
        "/v1/comments?uri={}",
        song.replace(':', "%3A").replace('/', "%2F")
    );
    let (_, t) = call(&app, "GET", &q, None).await;
    assert!(
        t["comments"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["post"] == c["post"] && x["mine"] == true),
        "{t}"
    );

    // Only your own comments can be deleted; yours goes, every version of it
    let (st, _) = call(
        &app,
        "DELETE",
        "/v1/comments?post=pubky://pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy/pub/social/v1/posts/0034A",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, d) = call(
        &app,
        "DELETE",
        &format!("/v1/comments?post={}", c["post"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{d}");
    assert_eq!(d["deleted"], 1);
    assert!(homeserver
        .public_paths(&z32, &format!("/pub/social/v1/posts/{id}/"))
        .await
        .unwrap()
        .is_empty());
    let (_, t) = call(&app, "GET", &q, None).await;
    assert!(t["comments"].as_array().unwrap().is_empty(), "{t}");

    // "Post about this" (B2): a note with the song as its embed and no parent
    let (st, p) = call(
        &app,
        "POST",
        "/v1/posts",
        Some(serde_json::json!({"uri": song, "content": "Listen to this"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p}");
    assert_eq!(p["embed"], song);
    let pid = p["id"].as_str().unwrap().to_string();
    assert_eq!(p["post"], format!("pubky://{raw}/pub/social/v1/posts/{pid}"));
    let shared = read(format!("/pub/social/v1/posts/{pid}/{pid}.json")).await;
    assert_eq!(
        (
            &shared["kind"],
            &shared["embed"],
            &shared["parent"],
            &shared["content"]
        ),
        (
            &"note".into(),
            &song.into(),
            &serde_json::Value::Null,
            &"Listen to this".into()
        )
    );
}

async fn call_as_method(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: &str,
) -> (StatusCode, serde_json::Value) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

/// A GET with a bearer token: its status, and its body as JSON when it is.
async fn call_as(app: &axum::Router, uri: &str, token: &str) -> (StatusCode, serde_json::Value) {
    call_as_method(app, "GET", uri, token).await
}

/// A node with a token, made by the node itself (`made`) or set in its config.
fn node_with_token(dir: &std::path::Path, name: &str, token: &str, made: bool) -> Arc<NodeState> {
    let db = dir.join(format!("{name}.sqlite"));
    let n = NodeState::new(
        NodeSettings {
            name: name.into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.join("art"),
            mirror_dir: dir.join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: Some(token.into()),
            subsonic_user: "pubky".into(),
            pubky: pm_pubky::PmPubkyConfig {
                network: pm_pubky::config::Network::Testnet,
                ..Default::default()
            },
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
    if made {
        let file = dir.join(format!("{name}-api-token"));
        std::fs::write(&file, token).unwrap();
        n.set_token_file(file);
    }
    n
}

/// The node record says where the node is, never how to sign in to it (ADR 0008). A record an
/// older version wrote with the node's API token is rewritten without it, and a token the node
/// made itself is replaced, so the copy on the homeserver opens nothing. A token set in the
/// config can't be replaced by the node: Health asks the owner to change it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_node_record_holds_no_token_and_an_old_one_is_retired() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    for made in [true, false] {
        let (session, _, _) = identity(&pubky, "pm-api-node-record").await;
        let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
        // A fake token, put together at run time so secret scanners don't read the test as a leak
        let old = ["older", "node", "credential", if made { "a" } else { "b" }].join("-");
        // What an older version wrote
        homeserver
            .write_object(
                &session,
                pm_pubky::homeserver::NODE_RECORD_PATH,
                &serde_json::json!({"name": "n", "api_url": "http://127.0.0.1:7788", "token": old, "version": "0", "updated_at": 1}),
            )
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let n = node_with_token(dir.path(), "n", &old, made);
        let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session));
        n.set_sync(Some(sync.clone()));
        sync.publish_node_for(&n).await.unwrap();
        let stored: serde_json::Value = sync
            .session()
            .storage()
            .get_json(pm_pubky::homeserver::NODE_RECORD_PATH)
            .await
            .unwrap();
        let text = stored.to_string();
        let now = n.token().unwrap();
        assert!(
            !text.contains(&old) && !text.contains(&now) && stored.get("token").is_none(),
            "{text}"
        );
        assert_eq!(stored["api_url"], "http://127.0.0.1:7788");
        let app = router(n.clone());
        if made {
            assert_ne!(now, old, "the published token was replaced");
            let file = std::fs::read_to_string(n.token_file().unwrap()).unwrap();
            assert_eq!(file.trim(), now);
            let (st, _) = call_as(&app, "/v1/info", &old).await;
            assert_eq!(st, StatusCode::UNAUTHORIZED, "the old token opens nothing");
        } else {
            assert_eq!(now, old, "a config token stays until the owner changes it");
            let (st, health) = call_as(&app, "/v1/health", &old).await;
            assert_eq!(st, StatusCode::OK);
            assert!(
                health
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| p["id"] == "api-token" && p["state"] == "change"),
                "{health}"
            );
        }
        // Published again (as after a token change): nothing more is replaced
        sync.publish_node_for(&n).await.unwrap();
        assert_eq!(n.token().unwrap(), now);
    }
}

/// Someone's shared collections come from a bounded listing of their homeserver, newest first:
/// a person with more public posts than the bound still shows their newest collections, one
/// past the bound is "not among their newest", and within the bound every post is listed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shared_view_lists_the_newest_posts_within_a_bound() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    use pm_pubky::homeserver::ListBounds;
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, z32, key) = identity(&pubky, "pm-api-bounded").await;
    let dir = tempfile::tempdir().unwrap();
    // One public playlist the node wrote, then 249 older copies of its public post at ids of
    // their own: 250 posts, 3 pages
    let a = node(dir.path(), "author");
    let app_a = router(a.clone());
    let sync = Arc::new(PubkySync::from_session(homeserver.clone(), session.clone()));
    a.set_sync(Some(sync.clone()));
    let (_, pl) = call(
        &app_a,
        "POST",
        "/v1/playlists",
        Some(serde_json::json!({
            "name": "Newest mix",
            "uris": ["https://musicbrainz.org/recording/833f00e1-781f-4edd-90e4-e52712618862"]
        })),
    )
    .await;
    let newest = pl["summary"]["id"].as_str().unwrap().to_string();
    call(
        &app_a,
        "PUT",
        &format!("/v1/playlists/{newest}/visibility"),
        Some(serde_json::json!({"public": true})),
    )
    .await;
    let r = sync.sync(&a.library).await.unwrap();
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let (heads, complete) = homeserver
        .v1_heads(
            &z32,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            ListBounds::SHARED,
        )
        .await
        .unwrap();
    assert!(complete);
    let body: serde_json::Value = serde_json::from_slice(
        &homeserver
            .get_bytes(&z32, &heads[&newest].path, Visibility::Public, None)
            .await
            .unwrap(),
    )
    .unwrap();
    let base = pm_pubky::ids::now_micros() - 600_000_000;
    let mut ids: Vec<String> = (0..249).map(|i| v1::id_of(base + i * 1_000)).collect();
    for id in &ids {
        homeserver
            .write_object(&session, &format!("/pub/social/v1/posts/{id}/{id}.json"), &body)
            .await
            .unwrap();
    }
    ids.push(newest.clone());
    let oldest = ids[0].clone();

    // Within the bound: every post is listed, 3 pages, newest first
    let (heads, complete) = homeserver
        .v1_heads(
            &z32,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            ListBounds::SHARED,
        )
        .await
        .unwrap();
    assert_eq!(heads.len(), 250);
    assert!(complete);
    let b = node(dir.path(), "reader");
    let app_b = router(b.clone());
    let (st, list) = call(&app_b, "GET", &format!("/v1/shared/{key}/playlists"), None).await;
    assert_eq!(st, StatusCode::OK, "{list}");
    let listed: Vec<String> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap().to_string())
        .collect();
    let mut newest_50: Vec<String> = ids[200..].to_vec();
    newest_50.reverse();
    assert_eq!(listed, newest_50, "the 50 newest, newest first");

    // A test-sized bound (120 entries, 2 pages) on the same homeserver: the newest 120 posts are
    // listed, the view shows the newest collections, and an older post still opens by its id
    // (only its own folder is listed for that)
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            pm_api::shared::SHARED_ENTRIES_FOR_TESTS.store(0, std::sync::atomic::Ordering::Relaxed);
        }
    }
    let _reset = Reset;
    pm_api::shared::SHARED_ENTRIES_FOR_TESTS.store(120, std::sync::atomic::Ordering::Relaxed);
    let (heads, complete) = homeserver
        .v1_heads(
            &z32,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            ListBounds {
                max_entries: 120,
                max_pages: 2,
                ..ListBounds::SHARED
            },
        )
        .await
        .unwrap();
    assert!(!complete);
    let got: Vec<&String> = heads.keys().collect();
    let want: Vec<&String> = ids[130..].iter().collect();
    assert_eq!(got, want, "the newest 120 posts");
    let (st, list) = call(&app_b, "GET", &format!("/v1/shared/{key}/playlists"), None).await;
    assert_eq!(st, StatusCode::OK, "{list}");
    assert_eq!(list.as_array().unwrap().len(), 50);
    assert_eq!(list[0]["id"], newest.as_str());
    let (st, one) = call(
        &app_b,
        "GET",
        &format!("/v1/shared/{key}/playlists/{newest}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{one}");
    let (st, one) = call(
        &app_b,
        "GET",
        &format!("/v1/shared/{key}/playlists/{oldest}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "a post past the bound opens by its id: {one}");
    let (st, one) = call(
        &app_b,
        "GET",
        &format!("/v1/shared/{key}/collections/{oldest}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{one}");
    // An id that is none, or a post that isn't there, is not found (and no account listing)
    let (st, _) = call(
        &app_b,
        "GET",
        &format!("/v1/shared/{key}/playlists/not-an-id"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = call(
        &app_b,
        "GET",
        &format!("/v1/shared/{key}/playlists/0035WKVKQDHSM"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

/// The owner's private files are listed in the time the listing's pages take: the size of each
/// file is read concurrently afterwards, outside the listing's deadline, so a large folder on a
/// slow homeserver lists instead of ending in `Cut` every time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_private_folder_lists_within_the_pages_deadline() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    use pm_pubky::homeserver::ListBounds;
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, _z32, _) = identity(&pubky, "pm-api-files").await;
    let dir = pm_pubky::homeserver::PRIVATE_FILES_DIR;
    // 2,000 small files (20 pages), 8 at a time
    let puts = (0..2_000).map(|i| {
        let session = &session;
        async move {
            session
                .storage()
                .put(format!("{dir}f{i:04}.flac").as_str(), vec![b'x'; 16 + i % 7])
                .await
                .unwrap();
        }
    });
    futures_util::StreamExt::collect::<Vec<()>>(futures_util::StreamExt::buffer_unordered(
        futures_util::stream::iter(puts),
        8,
    ))
    .await;
    // Twenty pages within one second: fine, since the 2,000 size reads are outside the deadline
    let bounds = ListBounds {
        deadline: std::time::Duration::from_secs(1),
        ..ListBounds::OWNER
    };
    let t = std::time::Instant::now();
    let files = homeserver
        .list_private_files_within(&session, bounds)
        .await
        .unwrap();
    assert_eq!(files.len(), 2_000);
    assert!(
        files
            .iter()
            .all(|f| f.size.is_some_and(|n| (16..23).contains(&n))),
        "{:?}",
        &files[..3]
    );
    eprintln!("listed 2,000 files with sizes in {:?}", t.elapsed());
    assert_eq!(
        homeserver.list_private_files(&session).await.unwrap().len(),
        2_000
    );
}

/// A listing with a listener's byte bounds is read by the node itself (each page capped before it
/// is parsed), with a grant session's own bearer for the private root: it lists exactly what the
/// SDK lists, over two pages, private and public.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_capped_listing_lists_what_the_sdk_lists() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    use pm_pubky::homeserver::ListBounds;
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, _z32, raw) = identity(&pubky, "pm-api-capped-list").await;
    assert!(
        session.as_grant().is_some(),
        "a grant session: the node's own bearer request is the one tested"
    );
    let roots = [
        ("/priv/social/v1/posts/", Visibility::Private),
        ("/pub/social/v1/posts/", Visibility::Public),
    ];
    for (root, _) in roots {
        let puts = (0..130).map(|i| {
            let session = &session;
            async move {
                session
                    .storage()
                    .put(format!("{root}{i:04}/{i:04}.json").as_str(), b"{}".to_vec())
                    .await
                    .unwrap();
            }
        });
        futures_util::StreamExt::collect::<Vec<()>>(futures_util::StreamExt::buffer_unordered(
            futures_util::stream::iter(puts),
            8,
        ))
        .await;
    }
    let capped = ListBounds {
        max_entry_bytes: 2 * 1024,
        max_bytes: 4 * 1024 * 1024,
        ..ListBounds::OWNER
    };
    // Keep `sdk` uncapped explicitly so this test continues comparing SDK paging against `capped`.
    let uncapped = ListBounds {
        max_entry_bytes: usize::MAX,
        max_bytes: usize::MAX,
        ..ListBounds::OWNER
    };
    for (root, visibility) in roots {
        let sdk = homeserver
            .list_tree(&raw, root, visibility, Some(&session), uncapped)
            .await
            .unwrap();
        let ours = homeserver
            .list_tree(&raw, root, visibility, Some(&session), capped)
            .await
            .unwrap();
        assert_eq!(ours.entries.len(), 130, "{root}");
        assert_eq!(ours, sdk, "{root}");
    }
}

/// A sign-in that replaces this node's while a sync runs ends that sync before its next write:
/// nothing of the old identity's lands in the library, nothing of the node's is pushed to the old
/// identity's homeserver, and the new sign-in's own sync takes over.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_in_switch_ends_the_old_sessions_sync() {
    use pm_api::sync::SyncError;
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    // Identity A, with a session for this node and one for another device of A's
    let signer_a = pubky.signer(Keypair::random());
    signer_a.signup(&hs, None).await.unwrap();
    let session_a = signer_a
        .signin_blocking(ClientId::new("pm-api-switch-node").unwrap())
        .await
        .unwrap();
    let session_a2 = signer_a
        .signin_blocking(ClientId::new("pm-api-switch-other").unwrap())
        .await
        .unwrap();
    let (session_b, _, _) = identity(&pubky, "pm-api-switch-b").await;
    let dir = tempfile::tempdir().unwrap();
    let bookmark = |n: &NodeState, i: u32| {
        let uri = pm_model::MusicUri::parse(&format!(
            "https://musicbrainz.org/recording/00000000-0000-4000-8000-{i:012}"
        ))
        .unwrap();
        n.library
            .lock()
            .unwrap()
            .add_bookmark(
                &pm_pubky::Bookmark::id_for(&uri),
                &uri.to_url(),
                1_700_000_000_000_000,
            )
            .unwrap();
        uri.to_url()
    };
    // A's other device put a bookmark on A's homeserver
    let other = node(dir.path(), "other");
    let theirs = bookmark(&other, 1);
    let sync_other = Arc::new(PubkySync::from_session(homeserver.clone(), session_a2));
    other.set_sync(Some(sync_other.clone()));
    let r = sync_other.sync(&other.library).await.unwrap();
    assert_eq!(r.pushed, 1, "{r:?}");
    // This node, signed in as A with a bookmark of its own queued, starts a sync; B signs in
    // before it gets anywhere
    let n = node(dir.path(), "n");
    let mine = bookmark(&n, 2);
    let sync_a = Arc::new(PubkySync::from_session(homeserver.clone(), session_a.clone()));
    n.set_sync(Some(sync_a.clone()));
    let pass = {
        let (sync_a, library) = (sync_a.clone(), n.library.clone());
        tokio::spawn(async move { sync_a.sync(&library).await })
    };
    let sync_b = Arc::new(PubkySync::from_session(homeserver.clone(), session_b));
    n.set_sync(Some(sync_b.clone()));
    assert!(sync_a.is_retired());
    let r = pass.await.unwrap();
    assert!(matches!(r, Err(SyncError::Replaced)), "{r:?}");
    // Nothing of A's here, nothing of the node's there
    let urls: Vec<String> = n
        .library
        .lock()
        .unwrap()
        .list_bookmarks()
        .unwrap()
        .into_iter()
        .map(|b| b.uri)
        .collect();
    assert_eq!(urls, [mine], "A's bookmark landed on the node");
    let on_a: Vec<String> = homeserver
        .read_v1_bookmarks_except(&session_a, &std::collections::HashMap::new())
        .await
        .unwrap()
        .into_iter()
        .map(|(_, url, _)| url)
        .collect();
    assert_eq!(on_a, [theirs], "the node's bookmark went to A's homeserver");
    // B's own sync is the one that runs now: the node's bookmark goes to B
    let r = sync_b.sync(&n.library).await.unwrap();
    assert_eq!((r.pushed, r.pulled), (1, 0), "{r:?}");
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    // A sync of the retired session, started later, writes nothing either
    assert!(matches!(sync_a.sync(&n.library).await, Err(SyncError::Replaced)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_smart_collections_round_trip_and_delete_on_testnet() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let keypair = Keypair::random();
    let signer = pubky.signer(keypair.clone());
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    signer.signup(&hs, None).await.unwrap();
    let session_a = signer
        .signin_blocking(ClientId::new("pm-api-test-smart-a").unwrap())
        .await
        .unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);

    let dir = tempfile::tempdir().unwrap();
    let a = node(dir.path(), "smart_a");
    let sync_a = Arc::new(PubkySync::from_session(homeserver.clone(), session_a.clone()));
    a.set_sync(Some(sync_a.clone()));
    let app_a = router(a.clone());

    let (st, created) = call(
        &app_a,
        "POST",
        "/v1/smart",
        Some(serde_json::json!({
            "name": "Testnet Dub",
            "reach": "me",
            "tags": ["dub"],
            "match": "any"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    let sc_id = created["id"].as_str().unwrap().to_string();

    // Node B signs into the same owner identity and opens /v1/smart: pulls Testnet Dub via prefs.json.
    let signer_b = pubky.signer(keypair.clone());
    let session_b = signer_b
        .signin_blocking(ClientId::new("pm-api-test-smart-b").unwrap())
        .await
        .unwrap();
    let b = node(dir.path(), "smart_b");
    let sync_b = Arc::new(PubkySync::from_session(homeserver.clone(), session_b));
    b.set_sync(Some(sync_b.clone()));
    let app_b = router(b.clone());

    let (st, list_b) = call(&app_b, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_b}");
    assert_eq!(list_b[0]["id"], sc_id);
    assert_eq!(list_b[0]["name"], "Testnet Dub");

    // Node B deletes it -> tombstone in prefs.json removes it on Node A on next sync.
    let (st, _) = call(&app_b, "DELETE", &format!("/v1/smart/{sc_id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, list_a) = call(&app_a, "GET", "/v1/smart", None).await;
    assert_eq!(st, StatusCode::OK, "{list_a}");
    assert!(list_a.as_array().unwrap().is_empty(), "{list_a}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn listener_smart_collections_round_trip_on_testnet() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    let pubky = Pubky::testnet().unwrap();
    let hs = PublicKey::try_from(TESTNET_HOMESERVER).unwrap();
    let ann_keypair = Keypair::random();
    let ann_signer = pubky.signer(ann_keypair.clone());
    ann_signer.signup(&hs, None).await.unwrap();
    let ann_z32 = ann_keypair.public_key().z32();

    let connect_grant = |node_app: axum::Router, token: String| {
        let signer = ann_signer.clone();
        async move {
            let (st, start) = call_as_method(&node_app, "POST", "/v1/me/homeserver/connect", &token).await;
            assert_eq!(st, StatusCode::OK, "{start}");
            let poll_id = start["id"].as_str().unwrap().to_string();
            let auth_url = start["url"].as_str().unwrap().to_string();
            let granted: pubky::Capabilities = pm_api::personal::PERSONAL_CAPABILITIES.parse().unwrap();
            signer
                .approve_auth_with_capabilities(&auth_url, &granted)
                .await
                .unwrap();
            for _ in 0..80 {
                let (stp, p) = call_as(
                    &node_app,
                    &format!("/v1/me/homeserver/connect/poll?id={poll_id}"),
                    &token,
                )
                .await;
                if stp == StatusCode::OK && p["state"] == "ok" {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            panic!("listener connect did not finish");
        }
    };

    let dir = tempfile::tempdir().unwrap();
    let dir_a = dir.path().join("node_a");
    let dir_b = dir.path().join("node_b");
    std::fs::create_dir_all(&dir_a).unwrap();
    std::fs::create_dir_all(&dir_b).unwrap();
    let a = node_with_token(&dir_a, "list_a", "owner-a", false);
    a.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({"people": [{"key": ann_z32, "access": "music", "music_enabled": true, "added_at": 0}]})
                .to_string(),
        )
        .unwrap();
    let ann_tok_a = pm_api::accounts::mint(&a, &ann_z32).unwrap();
    let app_a = router(a.clone());
    connect_grant(app_a.clone(), ann_tok_a.clone()).await;

    let req = Request::builder()
        .method("POST")
        .uri("/v1/smart")
        .header("authorization", format!("Bearer {ann_tok_a}"))
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::json!({
                "name": "Listener Testnet Dub",
                "reach": "me",
                "tags": ["dub"],
                "match": "any"
            })
            .to_string(),
        ))
        .unwrap();
    let resp = app_a.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let created: serde_json::Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let sc_id = created["id"].as_str().unwrap().to_string();

    // Second node with fresh database, Ann connects grant -> pulls Listener Testnet Dub from prefs.json.
    let b = node_with_token(&dir_b, "list_b", "owner-b", false);
    b.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({"people": [{"key": ann_z32, "access": "music", "music_enabled": true, "added_at": 0}]})
                .to_string(),
        )
        .unwrap();
    let ann_tok_b = pm_api::accounts::mint(&b, &ann_z32).unwrap();
    let app_b = router(b.clone());
    connect_grant(app_b.clone(), ann_tok_b.clone()).await;

    let (st, list_b) = call_as(&app_b, "/v1/smart", &ann_tok_b).await;
    assert_eq!(st, StatusCode::OK, "{list_b}");
    assert_eq!(list_b[0]["id"], sc_id);
    assert_eq!(list_b[0]["name"], "Listener Testnet Dub");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adr_0001_saves_reads_back_and_removes_tag_bookmark_and_collection_song() {
    if !enabled() {
        eprintln!("PM_TESTNET not set; skipping");
        return;
    }
    use axum::{extract::Path as AxumPath, routing::get, Json, Router};

    let rec1 = "11111111-1111-4111-8111-111111111101";
    let rec_url = format!("https://musicbrainz.org/recording/{rec1}");
    let isrc = "GBSIN0000001";
    let tidal_url = "https://tidal.com/track/101";

    let svc_mock = Router::new()
        .route(
            "/tracks/{id}",
            get(|AxumPath(id): AxumPath<String>| async move {
                Json(serde_json::json!({
                    "data": {
                        "id": id,
                        "attributes": { "title": "Testnet Song", "duration": "PT3M20S", "isrc": "GBSIN0000001" }
                    }
                }))
            }),
        )
        .route(
            "/v1/oauth2/token",
            axum::routing::post(|| async {
                Json(serde_json::json!({ "access_token": "app", "expires_in": 14400 }))
            }),
        );
    let svc_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let svc_base = format!("http://127.0.0.1:{}", svc_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(svc_l, svc_mock).await.unwrap() });

    let mb_mock = Router::new().route(
        "/isrc/{code}",
        get(|AxumPath(_code): AxumPath<String>| async move {
            Json(serde_json::json!({
                "recordings": [{
                    "id": "11111111-1111-4111-8111-111111111101",
                    "title": "Testnet Song",
                    "artist-credit": [{ "artist": { "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "name": "Same Artist" } }]
                }]
            }))
        }),
    );
    let mb_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mb_base = format!("http://127.0.0.1:{}", mb_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(mb_l, mb_mock).await.unwrap() });

    let pubky = Pubky::testnet().unwrap();
    let homeserver = NodeHomeserver::from_pubky_on(pubky.clone(), pm_pubky::Network::Testnet);
    let (session, z32, _raw) = identity(&pubky, "pm-api-adr0001").await;

    let dir = tempfile::tempdir().unwrap();
    let dir_a = dir.path().join("node_a");
    let dir_b = dir.path().join("node_b");
    std::fs::create_dir_all(&dir_a).unwrap();
    std::fs::create_dir_all(&dir_b).unwrap();

    let a = node(&dir_a, "a");
    a.set_contact("test@example.org").unwrap();
    *a.mb_base.write().unwrap() = mb_base;
    {
        let mut ep = a.tidal.write().unwrap();
        ep.api_base = svc_base.clone();
        ep.auth_base = svc_base;
        ep.creds = pm_api::tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    a.library
        .lock()
        .unwrap()
        .set_setting(
            "tidal.user",
            r#"{"access_token": "tu", "expires_at": 4000000000, "country": "CH"}"#,
        )
        .unwrap();
    let app_a = router(a.clone());

    // 1. Save a tag, a bookmark, and a public collection item from a TIDAL service URL.
    let (st, tag_r) = call(
        &app_a,
        "PUT",
        "/v1/tags",
        Some(serde_json::json!({ "uri": tidal_url, "label": "testnetcanon" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{tag_r}");
    assert_eq!(tag_r["uri"], rec_url, "{tag_r}");

    let (st, bm_r) = call(
        &app_a,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({ "uri": tidal_url })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{bm_r}");
    assert_eq!(bm_r["uri"], rec_url, "{bm_r}");

    let (st, col_r) = call(
        &app_a,
        "POST",
        "/v1/collections",
        Some(serde_json::json!({
            "name": "Testnet Canon",
            "uris": [tidal_url],
            "public": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{col_r}");
    let pid = col_r["summary"]["id"].as_str().unwrap().to_string();
    assert_eq!(col_r["playlist"]["items"][0]["uri"], rec_url, "{col_r}");
    assert_eq!(
        col_r["playlist"]["items"][0]["source"]["service"], "tidal",
        "{col_r}"
    );
    assert_eq!(
        col_r["playlist"]["items"][0]["source"]["uri"], tidal_url,
        "{col_r}"
    );

    // 2. Sync to homeserver and read back directly + via a fresh node B.
    let sync_a = Arc::new(PubkySync::from_session(homeserver.clone(), session.clone()));
    a.set_sync(Some(sync_a.clone()));
    let rep = sync_a.sync(&a.library).await.unwrap();
    assert!(rep.errors.is_empty(), "{:?}", rep.errors);

    let (_, _, tag_path) = v1::music_tag(&rec_url, "testnetcanon", 0).unwrap();
    let tag_bytes = homeserver
        .get_bytes(&z32, &tag_path, Visibility::Public, None)
        .await
        .unwrap();
    let tag_hs: serde_json::Value = serde_json::from_slice(&tag_bytes).unwrap();
    assert_eq!(tag_hs["uri"], rec_url);

    let bm_path = v1::bookmark_path(&rec_url).unwrap();
    let bm_bytes = homeserver
        .get_bytes(&z32, &bm_path, Visibility::Private, Some(sync_a.session()))
        .await
        .unwrap();
    assert_eq!(
        v1::music_bookmark(&bm_path, &bm_bytes).map(|(u, _)| u).as_deref(),
        Some(rec_url.as_str())
    );

    let public = homeserver
        .v1_heads(
            &z32,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    let post_bytes = homeserver
        .get_bytes(&z32, &public[&pid].path, Visibility::Public, None)
        .await
        .unwrap();
    let post_json: serde_json::Value = serde_json::from_slice(&post_bytes).unwrap();
    let post_content: serde_json::Value =
        serde_json::from_str(post_json["content"].as_str().unwrap()).unwrap();
    assert_eq!(post_content["items"][0]["uri"], rec_url);
    assert_eq!(
        post_content["items"][0]["ext"]["music"]["source"]["service"],
        "tidal"
    );
    assert_eq!(
        post_content["items"][0]["ext"]["music"]["source"]["uri"],
        tidal_url
    );

    // Fresh node B restores tag, bookmark, and collection item + pin from homeserver.
    let b = node(&dir_b, "b");
    let sync_b = Arc::new(PubkySync::from_session(homeserver.clone(), session));
    b.set_sync(Some(sync_b.clone()));
    let rep_b = sync_b.sync(&b.library).await.unwrap();
    assert!(rep_b.errors.is_empty(), "{:?}", rep_b.errors);
    let app_b = router(b.clone());
    let (st, tags_b) = call(&app_b, "GET", "/v1/tags", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(tags_b["tags"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["uri"] == rec_url && t["label"] == "testnetcanon"));
    let (st, bms_b) = call(&app_b, "GET", "/v1/bookmarks", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(bms_b["uris"].as_array().unwrap().iter().any(|u| u == &rec_url));
    let (st, col_b) = call(&app_b, "GET", &format!("/v1/playlists/{pid}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(col_b["playlist"]["items"][0]["uri"], rec_url);
    assert_eq!(col_b["playlist"]["items"][0]["source"]["uri"], tidal_url);

    // 3. Remove tag, bookmark, and collection song on node A and verify removal on homeserver.
    let enc_rec: String = url::form_urlencoded::byte_serialize(rec_url.as_bytes()).collect();
    let (st, _) = call(
        &app_a,
        "DELETE",
        &format!("/v1/tags?uri={enc_rec}&label=testnetcanon"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(&app_a, "DELETE", &format!("/v1/bookmarks?uri={enc_rec}"), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(&app_a, "DELETE", &format!("/v1/playlists/{pid}/items/0"), None).await;
    assert_eq!(st, StatusCode::OK);

    let rep2 = sync_a.sync(&a.library).await.unwrap();
    assert!(rep2.errors.is_empty(), "{:?}", rep2.errors);

    assert!(
        homeserver
            .get_bytes(&z32, &tag_path, Visibility::Public, None)
            .await
            .is_err(),
        "removed tag must be deleted on homeserver"
    );
    assert!(
        homeserver
            .get_bytes(&z32, &bm_path, Visibility::Private, Some(sync_a.session()))
            .await
            .is_err(),
        "removed bookmark must be deleted on homeserver"
    );
    let public2 = homeserver
        .v1_heads(
            &z32,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            pm_pubky::homeserver::ListBounds::OWNER,
        )
        .await
        .unwrap()
        .0;
    let post_bytes2 = homeserver
        .get_bytes(&z32, &public2[&pid].path, Visibility::Public, None)
        .await
        .unwrap();
    let post_json2: serde_json::Value = serde_json::from_slice(&post_bytes2).unwrap();
    let post_content2: serde_json::Value =
        serde_json::from_str(post_json2["content"].as_str().unwrap()).unwrap();
    assert_eq!(post_content2["items"].as_array().unwrap().len(), 0);
    let _ = isrc;
}
