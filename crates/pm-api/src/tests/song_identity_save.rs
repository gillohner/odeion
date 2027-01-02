//! Red tests for PR 2 ADR 0001 save behavior on node (`crates/pm-api`):
//! - Tags, bookmarks, collections (including `from_queue` and listener collections) save new entries
//!   under ADR 0001 (`recording/<mbid>`, else `isrc/<ISRC>`, else normalized service link) within
//!   a short wait, keeping the picked version pin (`source: { service, uri }`) on collections and
//!   persisting ISRC alongside MBID.
//! - Single & album with same ISRC join cleanly; remix/remaster stay separate; ambiguous ISRC keeps
//!   `isrc/<ISRC>`; no-ISRC, service down, slow timeout, YouTube/SoundCloud keep their links.
//! - Existing saved data is never rewritten/deleted and still plays & un-bookmarks/un-tags.
//! - Shared collection from a TIDAL person is played cleanly by a Qobuz-only person.

use super::*;
use axum::{
    extract::{Path, Query, State as AxumState},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

const ISRC_SHARED: &str = "GBSIN0000001";
const ISRC_REMIX: &str = "GBREM0000002";
const ISRC_AMB: &str = "GBAMB0000003";

const REC_1: &str = "11111111-1111-4111-8111-111111111101";
const REC_2: &str = "11111111-1111-4111-8111-111111111102";

#[derive(Default)]
struct NodeStandIn {
    down: AtomicBool,
    stall_track_ms: AtomicUsize,
}

async fn mock_tidal(AxumState(st): AxumState<Arc<NodeStandIn>>, Path(id): Path<String>) -> Response {
    if st.down.load(Ordering::SeqCst) {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error": "down"}))).into_response();
    }
    if id == "105" {
        let ms = st.stall_track_ms.load(Ordering::SeqCst);
        if ms > 0 {
            tokio::time::sleep(Duration::from_millis(ms as u64)).await;
        }
    }
    let (title, album, isrc) = match id.as_str() {
        "101" => ("Dawn Song", "Dawn Single", Some(ISRC_SHARED)),
        "102" => ("Dawn Song", "Club Remixes", Some(ISRC_REMIX)),
        "103" => ("Dawn Song", "No ISRC Release", None),
        "105" => ("Slow Song", "Slow Album", Some(ISRC_SHARED)),
        "301" => ("Ambiguous Song", "Ambiguous Release", Some(ISRC_AMB)),
        _ => ("Unknown", "Unknown Album", None),
    };
    Json(json!({
        "data": {
            "id": id,
            "attributes": {
                "title": title,
                "duration": "PT3M20S",
                "isrc": isrc,
                "popularity": 0.5
            },
            "relationships": {
                "artists": { "data": [{ "id": "9", "type": "artists" }] },
                "albums": { "data": [{ "id": "99", "type": "albums" }] }
            }
        },
        "included": [
            { "id": "9", "type": "artists", "attributes": { "name": "Same Artist" } },
            { "id": "99", "type": "albums", "attributes": { "title": album } }
        ]
    }))
    .into_response()
}

async fn mock_tidal_isrc(
    AxumState(st): AxumState<Arc<NodeStandIn>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if st.down.load(Ordering::SeqCst) {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error": "down"}))).into_response();
    }
    let data = if q.get("filter[isrc]").map(String::as_str) == Some(ISRC_SHARED) {
        vec![json!({
            "id": "101",
            "attributes": { "title": "Dawn Song", "duration": "PT3M20S", "isrc": ISRC_SHARED, "popularity": 0.5 }
        })]
    } else {
        vec![]
    };
    Json(json!({ "data": data })).into_response()
}

async fn mock_qobuz(
    AxumState(st): AxumState<Arc<NodeStandIn>>,
    Path(rest): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if st.down.load(Ordering::SeqCst) {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error": "down"}))).into_response();
    }
    if rest == "track/get" {
        let id = q.get("track_id").map(String::as_str).unwrap_or("");
        let (title, album, isrc) = match id {
            "201" => ("Dawn Song", "Complete Album", Some(ISRC_SHARED)),
            _ => ("Q Other", "Q Album", None),
        };
        return Json(json!({
            "id": id.parse::<u64>().unwrap_or(1),
            "title": title,
            "duration": 200,
            "isrc": isrc,
            "streamable": true,
            "performer": { "id": 7, "name": "Same Artist" },
            "album": {
                "id": format!("qa-{id}"),
                "title": album,
                "image": { "large": "https://static.qobuz.com/images/covers/20/20/2020_600.jpg" }
            }
        }))
        .into_response();
    }
    if rest == "track/search" {
        let query = q.get("query").map(String::as_str).unwrap_or("");
        let items = if query == ISRC_SHARED {
            vec![json!({
                "id": 201,
                "title": "Dawn Song",
                "duration": 200,
                "isrc": ISRC_SHARED,
                "streamable": true,
                "performer": { "id": 7, "name": "Same Artist" },
                "album": {
                    "id": "qa-201",
                    "title": "Complete Album",
                    "image": { "large": "https://static.qobuz.com/images/covers/20/20/2020_600.jpg" }
                }
            })]
        } else {
            vec![]
        };
        return Json(json!({ "tracks": { "items": items } })).into_response();
    }
    (StatusCode::NOT_FOUND, Json(json!({}))).into_response()
}

async fn mock_mb(Path(rest): Path<String>) -> Response {
    if let Some(mbid) = rest.strip_prefix("recording/") {
        let isrcs = match mbid {
            REC_1 => vec![ISRC_SHARED],
            REC_2 => vec![ISRC_REMIX],
            _ => vec![],
        };
        return Json(json!({
            "id": mbid,
            "title": "Dawn Song",
            "length": 200_000,
            "isrcs": isrcs,
            "artist-credit": [{ "artist": { "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "name": "Same Artist" } }],
            "releases": [{ "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "title": "Complete Album" }]
        }))
        .into_response();
    }
    let recs: Vec<&str> = match rest.as_str() {
        "isrc/GBSIN0000001" => vec![REC_1],
        "isrc/GBREM0000002" => vec![REC_2],
        "isrc/GBAMB0000003" => vec![REC_1, REC_2],
        _ => vec![],
    };
    let body: Vec<Value> = recs
        .into_iter()
        .map(|id| {
            json!({
                "id": id,
                "title": "Dawn Song",
                "artist-credit": [{ "artist": { "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "name": "Same Artist" } }]
            })
        })
        .collect();
    Json(json!({ "recordings": body })).into_response()
}

#[tokio::test]
async fn node_saves_under_adr_0001_with_pin_short_wait_and_preserves_old_data() {
    let _qobuz_lock = crate::qobuz::API_TEST_LOCK.lock().await;
    let stand = Arc::new(NodeStandIn::default());

    let svc_router = Router::new()
        .route("/tracks/{id}", get(mock_tidal))
        .route("/tracks", get(mock_tidal_isrc))
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(json!({ "access_token": "app", "expires_in": 14400 })) }),
        )
        .route("/qobuz/{*path}", get(mock_qobuz))
        .with_state(stand.clone());
    let svc_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let svc_base = format!("http://127.0.0.1:{}", svc_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(svc_l, svc_router).await.unwrap() });

    let mb_router = Router::new().route("/{*path}", get(mock_mb));
    let mb_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mb_base = format!("http://127.0.0.1:{}", mb_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(mb_l, mb_router).await.unwrap() });

    pm_sources::qobuz::set_api_base(&format!("{svc_base}/qobuz"));

    let dir = tempfile::tempdir().unwrap();
    let s = state_with(dir.path(), Some("s3cret"), Default::default()).await;
    s.set_contact("test@example.org").unwrap();
    *s.mb_base.write().unwrap() = mb_base;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = svc_base.clone();
        ep.auth_base = svc_base.clone();
        ep.creds = crate::tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            crate::qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(
            crate::qobuz::STATE_KEY,
            &json!({"enabled": true, "quality": "cd", "session": {"token": "qt", "hires": false}})
                .to_string(),
        )
        .unwrap();
        lib.set_setting(
            "tidal.user",
            r#"{"access_token": "tu", "expires_at": 4000000000, "country": "CH"}"#,
        )
        .unwrap();
        lib.set_setting("me.prefs", r#"{"play_order": ["qobuz", "tidal", "library"]}"#)
            .unwrap();
    }

    let app = router(s.clone());

    let tidal_single = "https://tidal.com/track/101";
    let qobuz_album = "https://open.qobuz.com/track/201";
    let tidal_remix = "https://tidal.com/track/102";
    let tidal_no_isrc = "https://tidal.com/track/103";
    let tidal_slow = "https://tidal.com/track/105";
    let tidal_amb = "https://tidal.com/track/301";
    let youtube_vid = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    let expected_rec1 = format!("https://musicbrainz.org/recording/{REC_1}");
    let expected_rec2 = format!("https://musicbrainz.org/recording/{REC_2}");
    let expected_amb_isrc = format!("https://musicbrainz.org/isrc/{ISRC_AMB}");

    // 1. Tagging TIDAL single & bookmarking Qobuz album both land under `recording/{REC_1}`.
    let (st, tag_t) = as_who(
        &app,
        "PUT",
        "/v1/tags".into(),
        "s3cret",
        Some(json!({ "uri": tidal_single, "label": "night" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{tag_t}");
    assert_eq!(
        tag_t["uri"], expected_rec1,
        "tag must promote single link to ADR 0001 recording: {tag_t}"
    );

    let (st, fav_q) = as_who(
        &app,
        "PUT",
        "/v1/bookmarks".into(),
        "s3cret",
        Some(json!({ "uri": qobuz_album })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{fav_q}");
    assert_eq!(
        fav_q["uri"], expected_rec1,
        "Qobuz album bookmark must join under ADR 0001 recording: {fav_q}"
    );

    let (st, fav_amb) = as_who(
        &app,
        "PUT",
        "/v1/bookmarks".into(),
        "s3cret",
        Some(json!({ "uri": tidal_amb })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{fav_amb}");
    assert_eq!(
        fav_amb["uri"], expected_amb_isrc,
        "ambiguous ISRC must stay on isrc URL: {fav_amb}"
    );

    // 2. Collection keeps ADR 0001 URL + picked service pin (`source`), separates remix,
    //    falls back to link for no-ISRC / YouTube.
    let (st, col) = as_who(
        &app,
        "POST",
        "/v1/playlists".into(),
        "s3cret",
        Some(json!({
            "name": "Node ADR0001",
            "uris": [tidal_single, qobuz_album, tidal_remix, tidal_no_isrc, youtube_vid]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{col}");
    let items = col["playlist"]["items"].as_array().unwrap();
    assert_eq!(items[0]["uri"], expected_rec1, "{col}");
    assert_eq!(items[0]["source"]["service"], "tidal", "{col}");
    assert_eq!(items[0]["source"]["uri"], tidal_single, "{col}");
    assert_eq!(items[1]["uri"], expected_rec1, "{col}");
    assert_eq!(items[1]["source"]["service"], "qobuz", "{col}");
    assert_eq!(items[1]["source"]["uri"], qobuz_album, "{col}");
    assert_eq!(items[2]["uri"], expected_rec2, "remix kept separate: {col}");
    assert_eq!(items[3]["uri"], tidal_no_isrc, "no-ISRC keeps link: {col}");
    assert_eq!(items[4]["uri"], youtube_vid, "YouTube keeps link: {col}");

    // 3. Slow track past short wait & service down fall back to service link promptly.
    stand.stall_track_ms.store(3500, Ordering::SeqCst);
    let t0 = Instant::now();
    let (st, slow_fav) = as_who(
        &app,
        "PUT",
        "/v1/bookmarks".into(),
        "s3cret",
        Some(json!({ "uri": tidal_slow })),
    )
    .await;
    let elapsed = t0.elapsed();
    assert_eq!(st, StatusCode::OK, "{slow_fav}");
    assert_eq!(
        slow_fav["uri"], tidal_slow,
        "slow track falls back to link: {slow_fav}"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "exceeded short wait: {elapsed:?}"
    );
    stand.stall_track_ms.store(0, Ordering::SeqCst);

    stand.down.store(true, Ordering::SeqCst);
    let down_url = "https://tidal.com/track/888";
    let (st, down_fav) = as_who(
        &app,
        "PUT",
        "/v1/bookmarks".into(),
        "s3cret",
        Some(json!({ "uri": down_url })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{down_fav}");
    assert_eq!(
        down_fav["uri"], down_url,
        "down service falls back to link: {down_fav}"
    );
    stand.down.store(false, Ordering::SeqCst);

    // 4. Shared collection from TIDAL person (with TIDAL pin on `recording/{REC_1}`)
    //    resolves on Qobuz for a Qobuz-only listener (`play-from`).
    let pid = col["summary"]["id"].as_str().unwrap();
    {
        let lib = s.library.lock().unwrap();
        // Owner's `REC_1` must also retain ISRC alongside MBID in SQLite!
        let rec_id_state = crate::song_identity::cached_link_identity(&lib, &expected_rec1);
        assert_eq!(
            rec_id_state.isrc.as_deref(),
            Some(ISRC_SHARED),
            "ISRC must be stored next to MBID in node SQLite: {rec_id_state:?}"
        );
    }

    // Disconnect TIDAL so this node only has Qobuz!
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting("tidal.user", "").unwrap();
    }
    let (st, pf) = as_who(
        &app,
        "GET",
        format!("/v1/playlists/{pid}/play-from"),
        "s3cret",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pf}");
    assert_eq!(
        pf["items"][0]["plays_from"]["service"], "qobuz",
        "TIDAL-pinned recording falls back cleanly to Qobuz: {pf}"
    );
    assert_eq!(pf["items"][0]["pin_unavailable"], true, "{pf}");

    // 5. Legacy bookmark under raw service link is never rewritten and deletes cleanly.
    let old_raw = "https://tidal.com/track/102";
    {
        let lib = s.library.lock().unwrap();
        let b = pm_pubky::Bookmark::new(pm_model::MusicUri::parse(old_raw).unwrap());
        lib.add_bookmark(&b.id, old_raw, b.created_at).unwrap();
    }
    let encoded_old: String = url::form_urlencoded::byte_serialize(old_raw.as_bytes()).collect();
    let (st, _) = as_who(
        &app,
        "DELETE",
        format!("/v1/bookmarks?uri={encoded_old}"),
        "s3cret",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, favs) = as_who(&app, "GET", "/v1/bookmarks".into(), "s3cret", None).await;
    let listed: Vec<&str> = favs["uris"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        !listed.contains(&old_raw),
        "legacy raw bookmark deleted cleanly: {listed:?}"
    );
    assert!(listed.contains(&expected_rec1.as_str()), "{listed:?}");

    // 6. AUTO source opt-out, playlists/add_items, tags/batch, and save_recording_isrcs non-destructive merge.
    let (st, auto_col) = as_who(
        &app,
        "POST",
        "/v1/collections".into(),
        "s3cret",
        Some(json!({
            "name": "Auto OptOut",
            "uris": [qobuz_album],
            "sources": [{ "service": "AUTO" }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{auto_col}");
    assert_eq!(auto_col["playlist"]["items"][0]["uri"], expected_rec1);
    assert!(
        auto_col["playlist"]["items"][0]["source"].is_null(),
        "case-insensitive AUTO must clear pin: {auto_col}"
    );

    let (st, added_item) = as_who(
        &app,
        "POST",
        format!("/v1/playlists/{pid}/items"),
        "s3cret",
        Some(json!({ "uris": [qobuz_album] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{added_item}");
    assert_eq!(added_item["playlist"]["items"][1]["uri"], expected_rec1);
    assert_eq!(added_item["playlist"]["items"][1]["source"]["service"], "qobuz");

    let (st, batch_r) = as_who(
        &app,
        "POST",
        "/v1/ai/tags/apply".into(),
        "s3cret",
        Some(json!({
            "pairs": [{ "uri": qobuz_album, "label": "batchcanon" }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{batch_r}");
    assert_eq!(batch_r["added"][0]["uri"], expected_rec1, "{batch_r}");

    {
        let lib = s.library.lock().unwrap();
        crate::song_identity::save_recording_isrcs(&lib, REC_1, &["GBEXT0000099".to_string()]);
        crate::song_identity::save_recording_isrcs(&lib, REC_1, &[ISRC_SHARED.to_string()]);
        let merged = crate::song_identity::cached_recording_isrcs(&lib, REC_1);
        assert!(
            merged.contains(&ISRC_SHARED.to_string()) && merged.contains(&"GBEXT0000099".to_string()),
            "save_recording_isrcs must merge without losing existing ISRCs: {merged:?}"
        );
    }

    // 7. PUT /v1/bookmarks with verbatim: true skips resolve_save_target so Undo restores exact service URI.
    let (st, bm_verb) = as_who(
        &app,
        "PUT",
        "/v1/bookmarks".into(),
        "s3cret",
        Some(json!({ "uri": old_raw, "verbatim": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{bm_verb}");
    assert_eq!(
        bm_verb["uri"], old_raw,
        "verbatim: true must preserve exact service URI even with cached MBID/ISRC: {bm_verb}"
    );
    let (_, favs_verb) = as_who(&app, "GET", "/v1/bookmarks".into(), "s3cret", None).await;
    let verb_uris: Vec<&str> = favs_verb["uris"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(verb_uris.contains(&old_raw), "{verb_uris:?}");
}
