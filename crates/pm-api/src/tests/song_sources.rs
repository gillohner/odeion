//! One way to know a song, whichever screen and service it comes from: the library's recording, TIDAL's
//! and Qobuz's ISRC and Pinakes' links put together. The stand-ins answer as the real services did on
//! 2027-01-01: a library song with only a MusicBrainz recording, services with only an ISRC, an ISRC
//! that names two recordings, and a Pinakes card with a link it only calls probable.

use super::*;
use axum::extract::Query;
use axum::routing::get;
use axum::Json;
use std::collections::HashMap;

const REC: &str = "11111111-1111-4111-8111-111111111111";
const OTHER: &str = "22222222-2222-4222-8222-222222222222";
/// Names [`REC`] only.
const ONE: &str = "GBAAA0000001";
/// Names both recordings: joins neither.
const BOTH: &str = "GBAAA0000002";

type Asked = Arc<std::sync::Mutex<Vec<String>>>;

async fn stand_ins(asked: Asked) -> String {
    let log = move |what: String| asked.lock().unwrap().push(what);
    let (mb, tidal, qobuz, card) = (log.clone(), log.clone(), log.clone(), log);
    let isrcs_of = |r: &str| if r == REC { vec![ONE, BOTH] } else { vec![BOTH] };
    let app = Router::new()
        .route(
            "/mb/recording",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                mb(format!("mb {}", q["query"]));
                let rows: Vec<_> = [REC, OTHER]
                    .into_iter()
                    .filter(|r| q["query"].contains(r) || isrcs_of(r).iter().any(|i| q["query"].contains(i)))
                    .map(|r| serde_json::json!({"id": r, "title": "Journey", "isrcs": isrcs_of(r)}))
                    .collect();
                Json(serde_json::json!({"count": rows.len(), "recordings": rows}))
            }),
        )
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                tidal(format!("tidal {}", q["filter[isrc]"]));
                let found = (q["filter[isrc]"] == ONE).then(|| serde_json::json!({"id": "11", "type": "tracks", "attributes": {"title": "Journey", "isrc": ONE, "duration": "PT3M"}}));
                Json(serde_json::json!({"data": found.into_iter().collect::<Vec<_>>()}))
            }),
        )
        .route(
            "/track/search",
            get(move |headers: HeaderMap, Query(q): Query<HashMap<String, String>>| async move {
                qobuz(format!("qobuz {} {}", headers["x-user-auth-token"].to_str().unwrap(), q["query"]));
                let song = serde_json::json!({"id": 551, "title": "Journey", "isrc": ONE, "streamable": true, "duration": 180, "album": {"id": "a1", "title": "Album"}});
                Json(serde_json::json!({"tracks": {"items": [song]}}))
            }),
        )
        .route(
            "/track/get",
            get(|| async {
                Json(serde_json::json!({"id": 77, "title": "Qobuz' name", "isrc": BOTH, "performer": {"name": "Sefa"}, "duration": 180, "album": {"id": "a1", "title": "Album", "image": {"large": "https://img/600.jpg"}}}))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                card(format!("pinakes {}", q["uri"]));
                if q["uri"].ends_with("qobuz.com/track/77") {
                    // (a name, and no cover)
                    return (StatusCode::OK, Json(serde_json::json!({"id": "c2", "uri": q["uri"], "status": "ok", "type": "MusicRecording", "name": "Pinakes' name", "site": "Qobuz"})));
                }
                if !q["uri"].ends_with(REC) {
                    return (StatusCode::NOT_FOUND, Json(serde_json::json!({})));
                }
                (StatusCode::OK, Json(serde_json::json!({
                    "id": "c1", "uri": q["uri"], "status": "ok", "type": "MusicRecording", "name": "Journey", "site": "MusicBrainz",
                    "also_on": [
                        {"uri": "https://open.spotify.com/track/2OBofMJx94NryV2SK8p8Zf", "site": "Spotify"},
                        {"uri": "https://music.apple.com/song/42", "site": "Apple Music", "derived": true, "kind": "maybe", "via": "itunes_song"},
                        {"uri": "https://www.deezer.com/track/9", "site": "Deezer", "derived": true, "kind": "maybe"},
                    ],
                })))
            }),
        )
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(serde_json::json!({}))) });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    base
}

fn add_song(lib: &Library, dir: &std::path::Path, file: &str, recording: &str) -> i64 {
    let mbid = pm_model::Mbid::parse(recording).unwrap();
    let mut t = untagged_track(dir.join(file), "Journey", "Sefa");
    t.recording_mbid = Some(mbid);
    t.canonical = Some((
        pm_model::MusicUri::Recording { mbid },
        pm_model::Confidence::TaggedMbid,
    ));
    lib.upsert_track(&t).unwrap().0
}

fn sources(page: &serde_json::Value) -> Vec<(String, bool)> {
    page["also_on"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| (v["source"].as_str().unwrap().to_string(), v["maybe"] == true))
        .collect()
}

#[tokio::test]
async fn the_library_tidal_qobuz_and_pinakes_know_one_song() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let asked: Asked = Default::default();
    let base = stand_ins(asked.clone()).await;
    qobuz::set_api_base(&base);
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, ben) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/mb");
    let mode = |token: &str| {
        serde_json::json!({"enabled": true, "quality": "max", "session": {"token": token, "user_id": token, "hires": true}})
            .to_string()
    };
    let (song, other) = {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(qobuz::STATE_KEY, &mode("t-owner")).unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode("t-anna"))
            .unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
        (
            add_song(&lib, dir.path(), "a.flac", REC),
            add_song(&lib, dir.path(), "b.flac", OTHER),
        )
    };

    // The library learns its ISRCs in two requests, for good
    assert!(song_identity::learn_library(&s, std::time::Duration::ZERO).await);
    let first = std::mem::take(&mut *asked.lock().unwrap());
    assert_eq!(first.len(), 2, "{first:?}");
    assert!(song_identity::learn_library(&s, std::time::Duration::ZERO).await);
    assert!(asked.lock().unwrap().is_empty(), "{:?}", asked.lock().unwrap());

    // Search: the song meets the service's by the ISRC that names only it
    let keys = |id: i64| {
        let lib = s.library.lock().unwrap();
        let t = lib.get_track(pm_model::TrackId(id)).unwrap().unwrap();
        let mut hit = [search::song_hit(&t).unwrap()];
        song_identity::add_song_keys(&lib, &mut hit);
        hit[0].keys.clone()
    };
    let has = |keys: &[String], k: &str| keys.iter().any(|x| x == k);
    assert!(has(&keys(song), &format!("isrc:{ONE}")), "{:?}", keys(song));
    assert!(!has(&keys(song), &format!("isrc:{BOTH}")), "{:?}", keys(song));
    assert!(!has(&keys(other), &format!("isrc:{BOTH}")), "{:?}", keys(other));
    let service_hit = |isrc: &str| {
        let lib = s.library.lock().unwrap();
        let mut hit = [search::SearchHit {
            kind: "song".into(),
            keys: vec![format!("isrc:{isrc}")],
            ..Default::default()
        }];
        song_identity::add_song_keys(&lib, &mut hit);
        hit[0].keys.clone()
    };
    assert!(
        has(&service_hit(ONE), &format!("mb:{REC}")),
        "{:?}",
        service_hit(ONE)
    );
    assert_eq!(
        service_hit(BOTH),
        [format!("isrc:{BOTH}")],
        "several recordings join none"
    );

    // The library song's page: TIDAL and Qobuz by the person's own sign-ins, Spotify from Pinakes,
    // and the probable ones last and marked
    let app = router(s.clone());
    let (anna_tok, ben_tok) = (
        accounts::mint(&s, anna).unwrap(),
        accounts::mint(&s, ben).unwrap(),
    );
    let page = |at: String, tok: &str| {
        let (app, tok) = (app.clone(), tok.to_string());
        async move {
            let (st, pg, _) = send_as(&app, "GET", &at, Some(&tok), &[], None).await;
            assert_eq!(st, StatusCode::OK, "{pg}");
            pg
        }
    };
    let pg = page(format!("/v1/item/song/mb-{REC}"), &anna_tok).await;
    let mut got = sources(&pg);
    let probable: Vec<_> = got.iter().rev().take(2).cloned().collect();
    assert!(probable.iter().all(|(_, maybe)| *maybe), "{got:?}");
    got.sort();
    got.retain(|(svc, _)| svc != "library");
    let want = [
        ("apple-music", true),
        ("deezer", true),
        ("qobuz", false),
        ("spotify", false),
        ("tidal", false),
    ];
    assert_eq!(got, want.map(|(svc, maybe)| (svc.to_string(), maybe)), "{pg}");
    let opens = pg["open_on"].to_string();
    assert!(!opens.contains("apple") && !opens.contains("deezer"), "{opens}");
    let seen = std::mem::take(&mut *asked.lock().unwrap());
    let to_qobuz: Vec<&String> = seen.iter().filter(|a| a.starts_with("qobuz")).collect();
    assert_eq!(
        to_qobuz,
        [&format!("qobuz t-anna {ONE}")],
        "her own sign-in, once"
    );
    assert!(!seen.iter().any(|a| a.contains(BOTH)), "{seen:?}");

    // Someone without Qobuz isn't shown what hers said, and nobody is asked for them
    let pg = page(format!("/v1/item/song/mb-{REC}"), &ben_tok).await;
    let got = sources(&pg);
    assert!(!got.iter().any(|(svc, _)| svc == "qobuz"), "{got:?}");
    assert!(got.contains(&("spotify".into(), false)), "{got:?}");
    assert!(
        !asked.lock().unwrap().iter().any(|a| a.starts_with("qobuz")),
        "{:?}",
        asked.lock().unwrap()
    );

    // Its row says the same, without the probable ones
    let body = serde_json::json!({"uris": [format!("https://musicbrainz.org/recording/{REC}")]});
    let (st, rows, _) = send_as(
        &app,
        "POST",
        "/v1/discover/describe",
        Some(&anna_tok),
        &[],
        Some(body),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rows}");
    let got: Vec<String> = sources(&rows[0]).into_iter().map(|(svc, _)| svc).collect();
    for svc in ["tidal", "qobuz", "spotify"] {
        assert!(got.iter().any(|g| g == svc), "{svc}: {got:?}");
    }
    assert!(
        !got.iter().any(|g| g == "apple-music" || g == "deezer"),
        "{got:?}"
    );

    // A card with a name and no cover: the name stays, the rest comes from the service; its ISRC of
    // two recordings makes it neither of them, and no library song is called the same
    let id = pm_sources::pages::page_id("https://open.qobuz.com/track/77");
    let pg = page(format!("/v1/item/song/{id}"), &anna_tok).await;
    assert_eq!(pg["title"], "Pinakes' name", "{pg}");
    assert_eq!(pg["artist"]["name"], "Sefa", "{pg}");
    assert_eq!(pg["image"], "https://img/600.jpg", "{pg}");
    assert_eq!(
        pg["song_uri"],
        format!("https://musicbrainz.org/isrc/{BOTH}"),
        "{pg}"
    );
    assert!(!sources(&pg).iter().any(|(svc, _)| svc == "library"), "{pg}");

    // A probable link joins nothing in search, a sure one does
    let keys = keys(song);
    assert!(
        has(
            &keys,
            "link:https://open.spotify.com/track/2OBofMJx94NryV2SK8p8Zf"
        ),
        "{keys:?}"
    );
    assert!(!keys.iter().any(|k| k.contains("deezer")), "{keys:?}");
}

/// Pinakes' probable links never reach a card's `also_on`, which everything joins by; they are kept
/// apart, also over a round through JSON.
#[test]
fn a_probable_link_is_never_among_a_cards_sure_ones() {
    let json = serde_json::json!({"id": "c1", "uri": "https://tidal.com/track/1", "status": "ok", "also_on": [
        {"uri": "https://music.apple.com/song/1", "site": "Apple Music", "derived": true, "kind": "maybe"},
        {"uri": "https://www.deezer.com/track/1", "site": "Deezer", "derived": true, "via": "deezer"},
    ]});
    let card: pm_pubky::pinakes::Card = serde_json::from_value(json.clone()).unwrap();
    let again: pm_pubky::pinakes::Card =
        serde_json::from_value(serde_json::to_value(&card).unwrap()).unwrap();
    let detail: pm_pubky::pinakes::ResourceDetail = serde_json::from_value(json).unwrap();
    for c in [&card, &again, &detail.card] {
        let sites =
            |l: &[pm_pubky::pinakes::AlsoOn]| l.iter().filter_map(|a| a.site.clone()).collect::<Vec<_>>();
        assert_eq!(sites(&c.also_on), ["Deezer"]);
        assert_eq!(sites(&c.probable()), ["Apple Music"]);
    }
}

/// What was learned later takes back what was kept before: an ISRC that turns out to name two
/// recordings, a card that turns out to be about two, and a list kept before links had a `maybe`.
#[tokio::test]
async fn a_join_that_turns_out_wrong_is_taken_back() {
    use pm_pubky::pinakes::Card;
    let base = stand_ins(Default::default()).await;
    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    let card = |uri: &str, rest: serde_json::Value| -> Card {
        let mut v = serde_json::json!({"id": uri, "uri": uri, "status": "ok", "type": "MusicRecording"});
        v.as_object_mut()
            .unwrap()
            .extend(rest.as_object().unwrap().clone());
        serde_json::from_value(v).unwrap()
    };
    let (tidal, qobuz) = ("https://tidal.com/track/11", "https://open.qobuz.com/track/551");
    let recording = format!("https://musicbrainz.org/recording/{REC}");
    let isrc = format!("https://musicbrainz.org/isrc/{BOTH}");
    {
        let lib = s.library.lock().unwrap();
        let keys = || {
            let mut hit = [search::SearchHit {
                kind: "song".into(),
                page: Some(tidal.into()),
                keys: vec![format!("isrc:{BOTH}")],
                ..Default::default()
            }];
            song_identity::add_song_keys(&lib, &mut hit);
            hit[0].keys.clone()
        };
        let sure = card(tidal, serde_json::json!({"isrc": BOTH, "mbid": REC}));
        song_identity::save_card_identity(&lib, tidal, &sure, None);
        let links = song_identity::links_of_cards(std::slice::from_ref(&sure));
        assert_eq!(links.len(), 1, "{links:?}");
        song_identity::keep_song_links(&lib, &isrc, "pinakes-key", links);
        assert!(keys().contains(&format!("mb:{REC}")), "{:?}", keys());
        song_identity::save_isrc_recordings(&lib, BOTH, &[REC.into(), OTHER.into()]);
        assert_eq!(keys(), [format!("isrc:{BOTH}"), format!("link:{tidal}")]);
        assert!(song_identity::known_song_links(&lib, &isrc).is_empty());

        // Two cards with the ISRC, each of another recording
        let other = card(qobuz, serde_json::json!({"isrc": BOTH, "mbid": OTHER}));
        assert!(song_identity::links_of_cards(&[sure, other]).is_empty());

        // A card that named a link, then two recordings
        let on = serde_json::json!([{"uri": tidal, "site": "TIDAL"}]);
        let one = card(&recording, serde_json::json!({"mbid": REC, "also_on": on}));
        song_identity::keep_card_links(&lib, &recording, &one, &one.also_on);
        assert_eq!(song_identity::known_song_links(&lib, &recording).len(), 1);
        let recs = [REC, OTHER].map(|r| format!("https://musicbrainz.org/recording/{r}"));
        let two = card(&recording, serde_json::json!({"recordings": recs, "also_on": on}));
        song_identity::keep_card_links(&lib, &recording, &two, &two.also_on);
        assert!(song_identity::known_song_links(&lib, &recording).is_empty());
    }
    let before = Version {
        source: "apple-music".into(),
        url: "https://music.apple.com/song/42".into(),
        ..Default::default()
    };
    crate::tidal::cache_put(&s, "pinakes.version.t", std::slice::from_ref(&before));
    let now = || crate::discover::also_on_versions(&s, "isrc:GBAAA0000009", "pinakes.version.t");
    assert!(
        now().await.is_empty(),
        "kept before the update: not taken for sure"
    );
    let from = Some("pinakes".to_string());
    crate::tidal::cache_put(&s, "pinakes.version.t", &[Version { from, ..before }]);
    assert_eq!(now().await.len(), 1, "kept since: used");
}

#[tokio::test]
async fn qobuz_and_library_songs_recover_pinakes_links_from_isrc_hub() {
    use axum::routing::post;
    use std::collections::BTreeMap;

    const CAYA_REC: &str = "70ac6733-068f-4613-b06b-bea17cfbcc30";
    const CAYA_ISRC: &str = "USGF19942503";
    const AAG_REC: &str = "d550b70a-31cd-4c23-a7c3-0f1488b84417";
    const AAG_ISRC: &str = "USGF19972701";
    const COLD_REC: &str = "66666666-6666-4666-8666-666666666666";
    const COLD_ISRC: &str = "USCLD0000001";
    const MULTI_ISRC: &str = "CH3960600037";
    const MULTI_A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const MULTI_B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const CONF_REC: &str = "33333333-3333-4333-8333-333333333333";
    const CONF_OTHER: &str = "44444444-4444-4444-8444-444444444444";
    const CONF_ISRC: &str = "USCNF0000001";
    const REV_REC: &str = "55555555-5555-4555-8555-555555555555";
    const REV_OTHER: &str = "77777777-7777-4777-8777-777777777777";
    const REV_ISRC: &str = "USREV0000001";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let pinakes_isrc_asks: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let pinakes_isrc_log = pinakes_isrc_asks.clone();

    let isrcs_of_rec = |mbid: &str| match mbid {
        CAYA_REC => vec![CAYA_ISRC],
        AAG_REC => vec![AAG_ISRC],
        COLD_REC => vec![COLD_ISRC],
        CONF_REC => vec![CONF_ISRC],
        _ => Vec::new(),
    };
    let recs_of_isrc = |isrc: &str| match isrc {
        CAYA_REC => Vec::new(),
        CAYA_ISRC => vec![CAYA_REC],
        AAG_ISRC => vec![AAG_REC],
        COLD_ISRC => vec![COLD_REC],
        CONF_ISRC => vec![CONF_REC],
        MULTI_ISRC => vec![MULTI_A, MULTI_B],
        _ => Vec::new(),
    };

    let mock = Router::new()
        .route(
            "/mb/recording/{id}",
            get(move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                Json(serde_json::json!({"id": id, "title": "Track", "isrcs": isrcs_of_rec(&id)}))
            }),
        )
        .route(
            "/mb/isrc/{isrc}",
            get(move |axum::extract::Path(isrc): axum::extract::Path<String>| async move {
                let recs: Vec<_> = recs_of_isrc(&isrc)
                    .into_iter()
                    .map(|id| serde_json::json!({"id": id, "title": "Track"}))
                    .collect();
                if recs.is_empty() {
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                } else {
                    (StatusCode::OK, Json(serde_json::json!({"isrc": isrc, "recordings": recs})))
                }
            }),
        )
        .route(
            "/mb/recording",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let rows: Vec<_> = [CAYA_REC, AAG_REC, COLD_REC, CONF_REC]
                    .into_iter()
                    .filter(|r| q["query"].contains(r) || isrcs_of_rec(r).iter().any(|i| q["query"].contains(i)))
                    .map(|r| serde_json::json!({"id": r, "title": "Track", "isrcs": isrcs_of_rec(r)}))
                    .collect();
                Json(serde_json::json!({"count": rows.len(), "recordings": rows}))
            }),
        )
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let data: Vec<_> = match q.get("filter[isrc]").map(String::as_str) {
                    Some(CAYA_ISRC) => vec![serde_json::json!({"id": "77610759", "type": "tracks", "attributes": {"title": "Come As You Are", "isrc": CAYA_ISRC, "duration": "PT3M39S"}})],
                    Some(AAG_ISRC) => vec![serde_json::json!({"id": "2570672", "type": "tracks", "attributes": {"title": "About A Girl (Live)", "isrc": AAG_ISRC, "duration": "PT3M38S"}})],
                    _ => Vec::new(),
                };
                Json(serde_json::json!({"data": data}))
            }),
        )
        .route(
            "/track/get",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let (id, title, isrc) = match q.get("track_id").map(String::as_str) {
                    Some("14158546") => (14158546_i64, "Come As You Are", CAYA_ISRC),
                    Some("755930") => (755930, "About A Girl (Live)", AAG_ISRC),
                    Some("755931") => (755931, "Cold Song", COLD_ISRC),
                    Some("999001") => (999001, "Falling", MULTI_ISRC),
                    _ => return (StatusCode::NOT_FOUND, Json(serde_json::json!({}))),
                };
                (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "id": id,
                        "title": title,
                        "isrc": isrc,
                        "performer": {"name": "Artist"},
                        "duration": 218,
                        "album": {"id": "a1", "title": "Album"}
                    })),
                )
            }),
        )
        .route(
            "/track/search",
            get(|| async { Json(serde_json::json!({"tracks": {"items": []}})) }),
        )
        .route(
            "/v1/search",
            get(|| async { Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false})) }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                if uri.contains("/isrc/") {
                    pinakes_isrc_log.lock().unwrap().push(uri.to_string());
                }
                if uri == format!("https://musicbrainz.org/recording/{CAYA_REC}")
                    || uri == format!("https://musicbrainz.org/recording/{AAG_REC}")
                    || uri == format!("https://musicbrainz.org/recording/{COLD_REC}")
                    || uri == format!("https://musicbrainz.org/recording/{CONF_REC}")
                    || uri == format!("https://musicbrainz.org/recording/{REV_REC}")
                    || uri == "https://open.qobuz.com/track/755931"
                {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "rec-empty", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Track", "site": "MusicBrainz",
                            "also_on": []
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/recording/{CONF_OTHER}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "rec-other", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Other Track", "site": "MusicBrainz",
                            "also_on": [{"uri": "https://music.apple.com/song/8888", "site": "Apple Music"}]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{CAYA_ISRC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-caya", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Come As You Are", "site": "MusicBrainz",
                            "facts": {"mbid": CAYA_REC, "isrc": CAYA_ISRC},
                            "also_on": [
                                {"uri": "https://tidal.com/track/77610759", "site": "TIDAL"},
                                {"uri": "https://open.spotify.com/track/0MKGH8UMfCnq5w7nG06oM5", "site": "Spotify"},
                                {"uri": "https://music.apple.com/song/1586410663", "site": "Apple Music"}
                            ]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{AAG_ISRC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-aag", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "About A Girl (Live)", "site": "MusicBrainz",
                            "facts": {"mbid": AAG_REC, "isrc": AAG_ISRC},
                            "also_on": [
                                {"uri": "https://tidal.com/track/2570672", "site": "TIDAL"},
                                {"uri": "https://open.spotify.com/track/48YkpE5enOln5c7jXSTuHL", "site": "Spotify"},
                                {"uri": "https://music.apple.com/song/999", "site": "Apple Music", "derived": true, "kind": "maybe"}
                            ]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{MULTI_ISRC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-multi", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "The Call", "site": "MusicBrainz",
                            "also_on": [{"uri": "https://open.spotify.com/track/trapMulti", "site": "Spotify"}]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{CONF_ISRC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-conflict", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Wrong", "site": "MusicBrainz",
                            "facts": {"mbid": CONF_OTHER, "isrc": CONF_ISRC},
                            "also_on": [{"uri": "https://open.spotify.com/track/trapConflict", "site": "Spotify"}]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{REV_ISRC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-reverse", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Other Reverse", "site": "MusicBrainz",
                            "also_on": [
                                {"uri": format!("https://musicbrainz.org/recording/{REV_OTHER}"), "site": "MusicBrainz"},
                                {"uri": "https://open.spotify.com/track/trapReverse", "site": "Spotify"}
                            ]
                        })),
                    );
                }
                (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
            }),
        )
        .route(
            "/v1/resolve",
            post(move |Json(body): Json<serde_json::Value>| async move {
                let uri = body["uri"].as_str().unwrap_or("");
                if uri == format!("https://musicbrainz.org/isrc/{COLD_ISRC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-cold", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Cold Song", "site": "MusicBrainz",
                            "facts": {"mbid": COLD_REC, "isrc": COLD_ISRC},
                            "also_on": [{"uri": "https://open.spotify.com/track/coldSpotify", "site": "Spotify"}]
                        })),
                    );
                }
                (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
            }),
        )
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(serde_json::json!({}))) });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/mb");
    for isrc in [CAYA_ISRC, AAG_ISRC, COLD_ISRC, MULTI_ISRC, CONF_ISRC] {
        crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{isrc}"), &[]);
    }
    let lib_caya = {
        let lib = s.library.lock().unwrap();
        let mode = |token: &str| {
            serde_json::json!({"enabled": true, "quality": "max", "session": {"token": token, "user_id": token, "hires": true}})
                .to_string()
        };
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(qobuz::STATE_KEY, &mode("t-owner")).unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode("t-anna"))
            .unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
        song_identity::save_isrc_recordings(&lib, CONF_ISRC, &[CONF_REC.into()]);
        song_identity::save_recording_isrcs(&lib, CONF_REC, &[CONF_ISRC.into()]);
        add_song(&lib, dir.path(), "caya.flac", CAYA_REC)
    };
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    // 1. Library song whose Pinakes recording card has empty `also_on` recovers Spotify & Apple Music via `isrc` hub
    let (st, pg_lib, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/lib-{lib_caya}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_lib}");
    let lib_sources: BTreeMap<String, Vec<String>> =
        pg_lib["also_on"]
            .as_array()
            .unwrap()
            .iter()
            .fold(BTreeMap::new(), |mut m, v| {
                m.entry(v["source"].as_str().unwrap().to_string())
                    .or_default()
                    .push(v["url"].as_str().unwrap_or("").to_string());
                m
            });
    assert!(
        lib_sources.contains_key("spotify") && lib_sources.contains_key("apple-music"),
        "library song page must recover Spotify & Apple Music from Pinakes ISRC card: {pg_lib}"
    );

    // 2. Qobuz song resolving to library-owned recording recovers Spotify & Apple Music (never duplicating Qobuz)
    let caya_qobuz_id = pm_sources::pages::page_id("https://open.qobuz.com/track/14158546");
    let (st, pg_caya, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{caya_qobuz_id}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_caya}");
    let caya_also = sources(&pg_caya);
    assert!(
        caya_also.contains(&("library".into(), false))
            && caya_also.contains(&("tidal".into(), false))
            && caya_also.contains(&("spotify".into(), false))
            && caya_also.contains(&("apple-music".into(), false)),
        "Qobuz song page backed by library recording must keep Spotify & Apple Music: {pg_caya}"
    );
    let caya_open: Vec<_> = pg_caya["open_on"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["source"].as_str().unwrap().to_string())
        .collect();
    assert!(
        caya_open.contains(&"spotify".into()) && caya_open.contains(&"apple-music".into()),
        "open_on must include Spotify & Apple Music: {pg_caya}"
    );

    // 3. Qobuz song NOT in library recovers Spotify + probable Apple Music (`maybe`), excluding `maybe` from `open_on`
    let aag_qobuz_id = pm_sources::pages::page_id("https://open.qobuz.com/track/755930");
    let (st, pg_aag, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{aag_qobuz_id}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_aag}");
    let aag_also = sources(&pg_aag);
    assert!(
        aag_also.contains(&("tidal".into(), false))
            && aag_also.contains(&("spotify".into(), false))
            && aag_also.contains(&("apple-music".into(), true)),
        "Qobuz song page not in library must recover Spotify & probable Apple Music from Pinakes ISRC card: {pg_aag}"
    );
    let aag_open: Vec<_> = pg_aag["open_on"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["source"].as_str().unwrap().to_string())
        .collect();
    assert!(!aag_open.contains(&"apple-music".into()), "{pg_aag}");

    // 3b. Cold ISRC (`by-uri` 404 -> `POST /v1/resolve`) resolves on a Qobuz song page
    let cold_qobuz_id = pm_sources::pages::page_id("https://open.qobuz.com/track/755931");
    let (st, pg_cold, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{cold_qobuz_id}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_cold}");
    assert!(
        sources(&pg_cold).contains(&("spotify".into(), false)),
        "cold Pinakes ISRC hub must resolve via /v1/resolve on Qobuz page: {pg_cold}"
    );

    // 4. Multi-recording ISRC (`CH3960600037`) must NOT join Pinakes links, local ISRC match, or `keep_card_links`
    {
        let lib = s.library.lock().unwrap();
        let mut local_dup = untagged_track(dir.path().join("dup.flac"), "The Call", "Gotthard");
        local_dup.isrc = Some(pm_model::Isrc::parse(MULTI_ISRC).unwrap());
        lib.upsert_track(&local_dup).unwrap();
    }
    let multi_qobuz_id = pm_sources::pages::page_id("https://open.qobuz.com/track/999001");
    let (st, pg_multi, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{multi_qobuz_id}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_multi}");
    assert!(
        !sources(&pg_multi)
            .iter()
            .any(|(svc, _)| svc == "spotify" || svc == "library"),
        "multi-recording ISRC must not join Pinakes links or library ISRC track: {pg_multi}"
    );
    assert!(
        pinakes_isrc_asks
            .lock()
            .unwrap()
            .iter()
            .any(|u| u.contains(CAYA_ISRC)),
        "{:?}",
        pinakes_isrc_asks.lock().unwrap()
    );
    {
        let lib = s.library.lock().unwrap();
        let isrc_uri = format!("https://musicbrainz.org/isrc/{MULTI_ISRC}");
        let card: pm_pubky::pinakes::Card = serde_json::from_value(serde_json::json!({
            "id": "isrc-multi",
            "uri": isrc_uri,
            "status": "ok",
            "also_on": [{"uri": "https://open.spotify.com/track/trapMulti", "site": "Spotify"}]
        }))
        .unwrap();
        song_identity::keep_card_links(&lib, &isrc_uri, &card, &card.also_on);
        assert!(
            song_identity::known_song_links(&lib, &isrc_uri).is_empty(),
            "keep_card_links must refuse Pinakes links on a multi-recording ISRC"
        );
    }

    // 5. Conflicting Pinakes ISRC card must not join `CONF_REC` nor black out `CONF_OTHER`, even in reverse order
    let (st, pg_conf, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{CONF_REC}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_conf}");
    assert!(
        !sources(&pg_conf).iter().any(|(svc, _)| svc == "spotify"),
        "ISRC card pointing to a different recording MBID must not join: {pg_conf}"
    );
    let (st, pg_other, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{CONF_OTHER}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_other}");
    assert!(
        sources(&pg_other).contains(&("apple-music".into(), false)),
        "other recording's own card must remain intact: {pg_other}"
    );
    // Reverse order: `isrc-{REV_ISRC}` opened before `REV_REC` learns `REV_ISRC -> [REV_REC]`
    let _ = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/isrc-{REV_ISRC}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    {
        let lib = s.library.lock().unwrap();
        song_identity::save_isrc_recordings(&lib, REV_ISRC, &[REV_REC.into()]);
        song_identity::save_recording_isrcs(&lib, REV_REC, &[REV_ISRC.into()]);
    }
    let (st, pg_rev, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{REV_REC}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_rev}");
    assert!(
        !sources(&pg_rev).iter().any(|(svc, _)| svc == "spotify"),
        "reverse-order conflicting ISRC card must be cleared once recording is known: {pg_rev}"
    );
}

#[tokio::test]
async fn youtube_and_deezer_appear_when_enabled_and_hide_when_switched_off() {
    const BOH_REC: &str = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    const AAG_REC: &str = "d550b70a-31cd-4c23-a7c3-0f1488b84417";
    const AAG_ISRC: &str = "USGF19972701";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let mock = Router::new()
        .route(
            "/mb/recording/{id}",
            get(move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                let isrcs = if id == AAG_REC { vec![AAG_ISRC] } else { Vec::new() };
                Json(serde_json::json!({"id": id, "title": "Song", "isrcs": isrcs}))
            }),
        )
        .route(
            "/mb/isrc/{isrc}",
            get(move |axum::extract::Path(isrc): axum::extract::Path<String>| async move {
                if isrc == AAG_ISRC {
                    (StatusCode::OK, Json(serde_json::json!({"isrc": isrc, "recordings": [{"id": AAG_REC, "title": "About A Girl"}]})))
                } else {
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                }
            }),
        )
        .route(
            "/track/get",
            get(|| async {
                Json(serde_json::json!({
                    "id": 755930, "title": "About A Girl", "isrc": AAG_ISRC,
                    "performer": {"name": "Nirvana"}, "duration": 218,
                    "album": {"id": "a1", "title": "Unplugged"}
                }))
            }),
        )
        .route(
            "/v1/search",
            get(|| async { Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false})) }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                if uri == format!("https://musicbrainz.org/recording/{BOH_REC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "boh", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Bohemian Rhapsody", "site": "MusicBrainz",
                            "also_on": [
                                {"uri": "https://open.spotify.com/track/2OBofMJx94NryV2SK8p8Zf", "site": "Spotify"},
                                {"uri": "https://www.deezer.com/track/66289986", "site": "Deezer"},
                                {"uri": "https://www.youtube.com/watch?v=bSnlKl_PoQU", "site": "YouTube"}
                            ]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/recording/{AAG_REC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "aag-empty", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "About A Girl", "site": "MusicBrainz",
                            "also_on": []
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{AAG_ISRC}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "aag-isrc", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "About A Girl", "site": "MusicBrainz",
                            "facts": {"mbid": AAG_REC, "isrc": AAG_ISRC},
                            "also_on": [
                                {"uri": "https://open.spotify.com/track/48YkpE5enOln5c7jXSTuHL", "site": "Spotify"},
                                {"uri": "https://www.deezer.com/track/1105733", "site": "Deezer"},
                                {"uri": "https://music.youtube.com/watch?v=_24pJQUj7zg", "site": "YouTube Music"}
                            ]
                        })),
                    );
                }
                (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
            }),
        )
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(serde_json::json!({}))) });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/mb");
    crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{AAG_ISRC}"), &[]);
    {
        let lib = s.library.lock().unwrap();
        let mode = |token: &str| {
            serde_json::json!({"enabled": true, "quality": "max", "session": {"token": token, "user_id": token, "hires": true}})
                .to_string()
        };
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(qobuz::STATE_KEY, &mode("t-owner")).unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode("t-anna"))
            .unwrap();
    }
    s.set_source_enabled("tidal", false).unwrap();
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    // Enabled YouTube + Deezer stay in `also_on` & `open_on` (both on `mb-...` and Qobuz `isrc` fallback)
    s.set_source_enabled("youtube", true).unwrap();
    s.set_source_enabled("deezer", true).unwrap();
    let (st, pg_boh, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{BOH_REC}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_boh}");
    let boh_also = sources(&pg_boh);
    assert!(
        boh_also.contains(&("youtube".into(), false)) && boh_also.contains(&("deezer".into(), false)),
        "enabled YouTube and Deezer must stay in also_on: {pg_boh}"
    );
    let open_svcs = |pg: &serde_json::Value| -> Vec<String> {
        pg["open_on"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["source"].as_str().unwrap().to_string())
            .collect()
    };
    let boh_open = open_svcs(&pg_boh);
    assert!(
        boh_open.contains(&"youtube".into()) && boh_open.contains(&"deezer".into()),
        "enabled YouTube and Deezer must stay in open_on: {pg_boh}"
    );
    let aag_qobuz_id = pm_sources::pages::page_id("https://open.qobuz.com/track/755930");
    let (st, pg_qobuz, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{aag_qobuz_id}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_qobuz}");
    let q_also = sources(&pg_qobuz);
    assert!(
        q_also.contains(&("youtube".into(), false)) && q_also.contains(&("deezer".into(), false)),
        "Qobuz song page must recover enabled YouTube Music and Deezer from Pinakes ISRC card: {pg_qobuz}"
    );
    let q_open = open_svcs(&pg_qobuz);
    assert!(
        q_open.contains(&"youtube".into()) && q_open.contains(&"deezer".into()),
        "{pg_qobuz}"
    );

    // Switched off on Sources: YouTube Music & Deezer disappear on song pages (including `open_on`) while Spotify stays
    s.set_source_enabled("youtube", false).unwrap();
    s.set_source_enabled("deezer", false).unwrap();
    let (st, pg_off, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{BOH_REC}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_off}");
    let off_also = sources(&pg_off);
    assert!(
        !off_also
            .iter()
            .any(|(svc, _)| svc == "youtube" || svc == "deezer"),
        "disabled YouTube and Deezer must be hidden from song page: {pg_off}"
    );
    assert!(off_also.contains(&("spotify".into(), false)), "{pg_off}");
    let (st, pg_qoff, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{aag_qobuz_id}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_qoff}");
    assert!(
        !sources(&pg_qoff)
            .iter()
            .any(|(svc, _)| svc == "youtube" || svc == "deezer")
            && !open_svcs(&pg_qoff)
                .iter()
                .any(|svc| svc == "youtube" || svc == "deezer"),
        "disabled YouTube Music and Deezer must stay hidden on Qobuz page too: {pg_qoff}"
    );
}
