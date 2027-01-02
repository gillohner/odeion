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

    // 4. Multi-recording ISRC (`CH3960600037`) must NOT join Pinakes links or `keep_card_links`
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
        !sources(&pg_multi).iter().any(|(svc, _)| svc == "spotify"),
        "multi-recording ISRC must not join Pinakes links: {pg_multi}"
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

#[tokio::test]
async fn conflicting_isrc_card_is_rejected_before_storing_when_mapping_uncached() {
    const R1_BYURI: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const R2_BYURI: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
    const I_BYURI: &str = "USCNF0000001";
    const R1_RESOLVE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    const R2_RESOLVE: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4";
    const I_RESOLVE: &str = "USCNF0000002";
    const R1_CARD_BYURI: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5";
    const R2_CARD_BYURI: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb6";
    const I_CARD_BYURI: &str = "USCNF0000003";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let mock = Router::new()
        .route(
            "/mb/recording/{id}",
            get(move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                Json(serde_json::json!({"id": id, "title": "Song", "isrcs": []}))
            }),
        )
        .route(
            "/mb/isrc/{isrc}",
            get(|| async { (StatusCode::NOT_FOUND, Json(serde_json::json!({}))) }),
        )
        .route(
            "/v1/search",
            get(|| async { Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false})) }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                if uri == "https://open.qobuz.com/track/888001" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "q-byuri", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "R1 Song", "site": "Qobuz",
                            "facts": {"mbid": R1_BYURI, "isrc": I_BYURI},
                            "also_on": []
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{I_BYURI}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-r2-byuri", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Wrong R2", "site": "MusicBrainz",
                            "facts": {"mbid": R2_BYURI, "isrc": I_BYURI},
                            "also_on": [
                                {"uri": format!("https://musicbrainz.org/recording/{R2_BYURI}"), "site": "MusicBrainz"},
                                {"uri": "https://tidal.com/track/777991", "site": "TIDAL"}
                            ]
                        })),
                    );
                }
                if uri == "https://open.qobuz.com/track/888002" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "q-resolve", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "R1 Resolve", "site": "Qobuz",
                            "facts": {"mbid": R1_RESOLVE, "isrc": I_RESOLVE},
                            "also_on": []
                        })),
                    );
                }
                if uri == "https://open.qobuz.com/track/888003" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "q-card-byuri", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "R1 HasOther", "site": "Qobuz",
                            "facts": {"mbid": R1_CARD_BYURI, "isrc": I_CARD_BYURI},
                            "also_on": [{"uri": "https://open.spotify.com/track/r1spotify", "site": "Spotify"}]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{I_CARD_BYURI}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-r2-card-byuri", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Wrong R2 HasOther", "site": "MusicBrainz",
                            "facts": {"mbid": R2_CARD_BYURI, "isrc": I_CARD_BYURI},
                            "also_on": [
                                {"uri": format!("https://musicbrainz.org/recording/{R2_CARD_BYURI}"), "site": "MusicBrainz"},
                                {"uri": "https://tidal.com/track/777993", "site": "TIDAL"}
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
                if uri == format!("https://musicbrainz.org/isrc/{I_RESOLVE}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-r2-resolve", "uri": uri, "status": "ok",
                            "type": "MusicRecording", "name": "Wrong R2 Resolve", "site": "MusicBrainz",
                            "facts": {"mbid": R2_RESOLVE, "isrc": I_RESOLVE},
                            "also_on": [
                                {"uri": format!("https://musicbrainz.org/recording/{R2_RESOLVE}"), "site": "MusicBrainz"},
                                {"uri": "https://tidal.com/track/777992", "site": "TIDAL"}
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
    for isrc in [I_BYURI, I_RESOLVE, I_CARD_BYURI] {
        crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{isrc}"), &[]);
    }
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    for (qobuz_url, isrc, bad_tidal) in [
        (
            "https://open.qobuz.com/track/888001",
            I_BYURI,
            "https://tidal.com/track/777991",
        ),
        (
            "https://open.qobuz.com/track/888002",
            I_RESOLVE,
            "https://tidal.com/track/777992",
        ),
        (
            "https://open.qobuz.com/track/888003",
            I_CARD_BYURI,
            "https://tidal.com/track/777993",
        ),
    ] {
        {
            let lib = s.library.lock().unwrap();
            assert!(
                song_identity::sure_recording(&lib, isrc).is_none(),
                "precondition: no ISRC->recording mapping cached for {isrc}"
            );
            song_identity::save_link_identity(&lib, qobuz_url, Some(isrc), None, None);
        }
        let pid = pm_sources::pages::page_id(qobuz_url);
        let (st, pg, _) = send_as(
            &app,
            "GET",
            &format!("/v1/item/song/{pid}"),
            Some(&tok),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{pg}");
        assert!(
            !sources(&pg).iter().any(|(svc, _)| svc == "tidal"),
            "song page for {qobuz_url} must exclude R2 TIDAL link: {pg}"
        );
        let open_urls: Vec<_> = pg["open_on"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["url"].as_str())
            .collect();
        assert!(
            !open_urls.contains(&bad_tidal),
            "open_on must exclude R2 TIDAL link {bad_tidal}: {pg}"
        );
        assert!(
            pg["plays_from"].is_null(),
            "plays_from must not offer R2 TIDAL link: {pg}"
        );
        let lib = s.library.lock().unwrap();
        let isrc_uri = format!("https://musicbrainz.org/isrc/{isrc}");
        assert!(
            !song_identity::known_song_links(&lib, &isrc_uri)
                .iter()
                .any(|l| l.url == bad_tidal),
            "stored ISRC links must exclude R2 TIDAL link {bad_tidal}"
        );
        assert!(
            !song_identity::known_song_links(&lib, qobuz_url)
                .iter()
                .any(|l| l.url == bad_tidal),
            "stored Qobuz links must exclude R2 TIDAL link {bad_tidal}"
        );
    }

    // Even if another caller ingested `isrc/{I}` first (with `mbid.of.link` NOT cached on the
    // Qobuz URL), `R1`'s Qobuz page must still filter out `R2`'s stored ISRC link via `want_mbid`.
    let q_pre_url = "https://open.qobuz.com/track/888001";
    let pre_isrc_uri = format!("https://musicbrainz.org/isrc/{I_BYURI}");
    assert!(matches!(
        crate::pinakes_reader::card(&s, &pre_isrc_uri).await,
        crate::pinakes_reader::Card::Found(_)
    ));
    let pid_pre = pm_sources::pages::page_id(q_pre_url);
    let (st, pg_pre, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{pid_pre}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_pre}");
    assert!(
        !sources(&pg_pre).iter().any(|(svc, _)| svc == "tidal"),
        "Qobuz R1 page must still exclude R2 TIDAL link even when ISRC card was ingested by another caller: {pg_pre}"
    );
}

#[tokio::test]
async fn pinakes_isrc_error_backoff_respects_retry_after_and_preserves_found() {
    use axum::response::IntoResponse;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

    const REC_429: &str = "11111111-1111-4111-8111-200000000429";
    const ISRC_429: &str = "USERR0000429";
    const REC_503: &str = "11111111-1111-4111-8111-200000000503";
    const ISRC_503: &str = "USERR0000503";
    const REC_TO: &str = "11111111-1111-4111-8111-200000000504";
    const ISRC_TO: &str = "USERR0000504";
    const REC_FOUND: &str = "11111111-1111-4111-8111-200000000200";
    const ISRC_FOUND: &str = "USERR0000200";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let count_429 = Arc::new(AtomicUsize::new(0));
    let count_503 = Arc::new(AtomicUsize::new(0));
    let count_to = Arc::new(AtomicUsize::new(0));
    let count_found = Arc::new(AtomicUsize::new(0));
    let found_fail = Arc::new(AtomicBool::new(false));
    let release_to = Arc::new(tokio::sync::Notify::new());

    let mock = Router::new()
        .route(
            "/mb/recording/{id}",
            get(move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                Json(serde_json::json!({"id": id, "title": "Song", "isrcs": []}))
            }),
        )
        .route(
            "/mb/isrc/{isrc}",
            get(|| async { (StatusCode::NOT_FOUND, Json(serde_json::json!({}))) }),
        )
        .route(
            "/v1/search",
            get(|| async { Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false})) }),
        )
        .route(
            "/v1/resources/by-uri",
            get({
                let count_429 = count_429.clone();
                let count_503 = count_503.clone();
                let count_to = count_to.clone();
                let count_found = count_found.clone();
                let found_fail = found_fail.clone();
                let release_to = release_to.clone();
                move |Query(q): Query<HashMap<String, String>>| {
                    let count_429 = count_429.clone();
                    let count_503 = count_503.clone();
                    let count_to = count_to.clone();
                    let count_found = count_found.clone();
                    let found_fail = found_fail.clone();
                    let release_to = release_to.clone();
                    async move {
                        let uri = q["uri"].as_str();
                        // Branch 1 (card): q-429 has no other card
                        if uri == "https://open.qobuz.com/track/991429" {
                            return (
                                StatusCode::OK,
                                Json(serde_json::json!({
                                    "id": "q-429", "uri": uri, "status": "ok",
                                    "type": "MusicRecording", "name": "429 Song", "site": "Qobuz",
                                    "facts": {"mbid": REC_429, "isrc": ISRC_429},
                                    "also_on": []
                                })),
                            )
                            .into_response();
                        }
                        if uri == format!("https://musicbrainz.org/isrc/{ISRC_429}") {
                            count_429.fetch_add(1, SeqCst);
                            return (
                                StatusCode::TOO_MANY_REQUESTS,
                                [(axum::http::header::RETRY_AFTER, "2")],
                                Json(serde_json::json!({"error": "rate limited"})),
                            )
                                .into_response();
                        }
                        // Branch 2 (card_by_uri): q-503 already has another card
                        if uri == "https://open.qobuz.com/track/991503" {
                            return (
                                StatusCode::OK,
                                Json(serde_json::json!({
                                    "id": "q-503", "uri": uri, "status": "ok",
                                    "type": "MusicRecording", "name": "503 Song", "site": "Qobuz",
                                    "facts": {"mbid": REC_503, "isrc": ISRC_503},
                                    "also_on": [{"uri": "https://open.spotify.com/track/hasother503", "site": "Spotify"}]
                                })),
                            )
                            .into_response();
                        }
                        if uri == format!("https://musicbrainz.org/isrc/{ISRC_503}") {
                            count_503.fetch_add(1, SeqCst);
                            return (
                                StatusCode::SERVICE_UNAVAILABLE,
                                [(axum::http::header::RETRY_AFTER, "2")],
                                Json(serde_json::json!({"error": "unavailable"})),
                            )
                                .into_response();
                        }
                        // Timeout branch
                        if uri == "https://open.qobuz.com/track/991504" {
                            return (
                                StatusCode::OK,
                                Json(serde_json::json!({
                                    "id": "q-to", "uri": uri, "status": "ok",
                                    "type": "MusicRecording", "name": "Timeout Song", "site": "Qobuz",
                                    "facts": {"mbid": REC_TO, "isrc": ISRC_TO},
                                    "also_on": [{"uri": "https://open.spotify.com/track/hasother504", "site": "Spotify"}]
                                })),
                            )
                            .into_response();
                        }
                        if uri == format!("https://musicbrainz.org/isrc/{ISRC_TO}") {
                            count_to.fetch_add(1, SeqCst);
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_secs(10),
                                release_to.notified(),
                            )
                            .await;
                            return (
                                StatusCode::GATEWAY_TIMEOUT,
                                Json(serde_json::json!({"error": "timeout"})),
                            )
                                .into_response();
                        }
                        // Found card preserved under subsequent 503
                        if uri == "https://open.qobuz.com/track/991200" {
                            return (
                                StatusCode::OK,
                                Json(serde_json::json!({
                                    "id": "q-found", "uri": uri, "status": "ok",
                                    "type": "MusicRecording", "name": "Found Song", "site": "Qobuz",
                                    "facts": {"mbid": REC_FOUND, "isrc": ISRC_FOUND},
                                    "also_on": []
                                })),
                            )
                            .into_response();
                        }
                        if uri == format!("https://musicbrainz.org/isrc/{ISRC_FOUND}") {
                            count_found.fetch_add(1, SeqCst);
                            if found_fail.load(SeqCst) {
                                return (
                                    StatusCode::SERVICE_UNAVAILABLE,
                                    Json(serde_json::json!({"error": "unavailable"})),
                                )
                                    .into_response();
                            }
                            return (
                                StatusCode::OK,
                                Json(serde_json::json!({
                                    "id": "isrc-found", "uri": uri, "status": "ok",
                                    "type": "MusicRecording", "name": "Found Song", "site": "MusicBrainz",
                                    "facts": {"mbid": REC_FOUND, "isrc": ISRC_FOUND},
                                    "also_on": [{"uri": "https://music.apple.com/song/999200", "site": "Apple Music", "derived": true, "kind": "maybe"}]
                                })),
                            )
                                .into_response();
                        }
                        (StatusCode::NOT_FOUND, Json(serde_json::json!({}))).into_response()
                    }
                }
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
    *s.pinakes_reader.retry_after.lock().unwrap() = std::time::Duration::from_millis(50);
    for isrc in [ISRC_429, ISRC_503, ISRC_TO, ISRC_FOUND] {
        crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{isrc}"), &[]);
    }

    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    for (qobuz_url, isrc) in [
        ("https://open.qobuz.com/track/991429", ISRC_429),
        ("https://open.qobuz.com/track/991503", ISRC_503),
        ("https://open.qobuz.com/track/991504", ISRC_TO),
        ("https://open.qobuz.com/track/991200", ISRC_FOUND),
    ] {
        let lib = s.library.lock().unwrap();
        song_identity::save_link_identity(&lib, qobuz_url, Some(isrc), None, None);
    }

    // 1. 429 on `card` branch: single request, honors Retry-After: 2 (even though retry_after=50ms)
    let id_429 = pm_sources::pages::page_id("https://open.qobuz.com/track/991429");
    let (st, _, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_429}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let (st, _, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_429}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        count_429.load(SeqCst),
        1,
        "429 with Retry-After: 2 must be asked once and backed off across reloads"
    );

    // 2. 503 on `card_by_uri` branch: single request, honors Retry-After: 2
    let id_503 = pm_sources::pages::page_id("https://open.qobuz.com/track/991503");
    let (st, _, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_503}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let (st, _, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_503}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        count_503.load(SeqCst),
        1,
        "503 with Retry-After: 2 must be asked once and backed off across reloads"
    );

    // 3. Timeout on Pinakes ISRC lookup: reload while hung in-flight AND after completion
    // returns immediately without asking again.
    *s.pinakes_reader.retry_after.lock().unwrap() = std::time::Duration::from_secs(2);
    let id_to = pm_sources::pages::page_id("https://open.qobuz.com/track/991504");
    let (st, _, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_to}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let reload_inflight = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        send_as(
            &app,
            "GET",
            &format!("/v1/item/song/{id_to}"),
            Some(&tok),
            &[],
            None,
        ),
    )
    .await
    .expect("timed-out ISRC reload while hung must return immediately from backoff cache");
    assert_eq!(reload_inflight.0, StatusCode::OK);
    release_to.notify_waiters();
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let reload = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        send_as(
            &app,
            "GET",
            &format!("/v1/item/song/{id_to}"),
            Some(&tok),
            &[],
            None,
        ),
    )
    .await
    .expect("timed-out ISRC reload after completion must stay backed off");
    assert_eq!(reload.0, StatusCode::OK);
    assert_eq!(
        count_to.load(SeqCst),
        1,
        "timed-out ISRC lookup must not re-query Pinakes on immediate reload"
    );
    *s.pinakes_reader.retry_after.lock().unwrap() = std::time::Duration::from_millis(50);

    // 4. Existing Found card (short-TTL empty also_on with probable link) is refreshed after TTL
    // expiry, hits 503 (`count_found == 2`), preserves the Found card, and backs off (`count_found` stays 2).
    *s.pinakes_reader.retry_after.lock().unwrap() = std::time::Duration::from_millis(500);
    let id_found = pm_sources::pages::page_id("https://open.qobuz.com/track/991200");
    let (st, pg_ok, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_found}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(sources(&pg_ok).contains(&("apple-music".into(), true)));
    assert_eq!(count_found.load(SeqCst), 1);
    tokio::time::sleep(std::time::Duration::from_millis(550)).await;
    found_fail.store(true, SeqCst);
    let (st, pg_still, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_found}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        count_found.load(SeqCst),
        2,
        "must attempt refresh after short TTL"
    );
    assert!(
        sources(&pg_still).contains(&("apple-music".into(), true)),
        "existing Found card must never be hidden during Pinakes 503 error: {pg_still}"
    );
    let (st, pg_backoff, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{id_found}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(sources(&pg_backoff).contains(&("apple-music".into(), true)));
    assert_eq!(
        count_found.load(SeqCst),
        2,
        "preserved Found card must stay backed off after 503"
    );
}

#[tokio::test]
async fn pinakes_switch_clears_isrc_mbid_declarations() {
    const ISRC: &str = "USSWT0000001";
    const R_OLD: &str = "11111111-1111-4111-8111-300000000001";
    const R_NEW: &str = "11111111-1111-4111-8111-300000000002";

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: "http://127.0.0.1:1".into(),
        nexus_base: "http://127.0.0.1:1".into(),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky).await;
    let isrc_uri = format!("https://musicbrainz.org/isrc/{ISRC}");
    {
        let lib = s.library.lock().unwrap();
        let old_detail: pm_pubky::pinakes::ResourceDetail = serde_json::from_value(serde_json::json!({
            "id": "old-isrc",
            "uri": isrc_uri,
            "status": "ok",
            "type": "MusicRecording",
            "facts": {"mbid": R_OLD, "isrc": ISRC},
            "also_on": [{"uri": "https://open.spotify.com/track/old", "site": "Spotify"}]
        }))
        .unwrap();
        song_identity::keep_card(&lib, &isrc_uri, &old_detail);
    }

    s.set_pinakes_base("http://127.0.0.1:2").unwrap();

    {
        let lib = s.library.lock().unwrap();
        let new_card: pm_pubky::pinakes::Card = serde_json::from_value(serde_json::json!({
            "id": "new-isrc",
            "uri": isrc_uri,
            "status": "ok",
            "type": "MusicRecording",
            "mbid": R_NEW,
            "also_on": [{"uri": "https://open.spotify.com/track/newvalid", "site": "Spotify"}]
        }))
        .unwrap();
        song_identity::keep_card_links(&lib, &isrc_uri, &new_card, &new_card.also_on);
        song_identity::save_isrc_recordings(&lib, ISRC, &[R_NEW.into()]);
        let links = song_identity::known_song_links(&lib, &isrc_uri);
        assert!(
            links
                .iter()
                .any(|l| l.url == "https://open.spotify.com/track/newvalid"),
            "new Pinakes server's valid link must not be cleared by stale old-server declaration: {links:?}"
        );
    }
}

#[tokio::test]
async fn also_on_versions_isrc_recording_check_and_legacy_undeclared_rows() {
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

    const I_CONFLICT: &str = "USKEY0000001";
    const R1_CONFLICT: &str = "11111111-1111-4111-8111-400000000001";
    const R2_CONFLICT: &str = "22222222-2222-4222-8222-400000000002";

    const I_RIGHT: &str = "USKEY0000002";
    const R_RIGHT: &str = "11111111-1111-4111-8111-400000000003";

    const I_UNKNOWN: &str = "USKEY0000003";
    const R_UNKNOWN_CARD: &str = "22222222-2222-4222-8222-400000000004";

    const I_LEGACY: &str = "USKEY0000004";
    const R_LEGACY: &str = "11111111-1111-4111-8111-400000000005";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let legacy_ready = Arc::new(AtomicBool::new(false));
    let legacy_ready_srv = legacy_ready.clone();

    let mock = Router::new()
        .route(
            "/mb/recording/{id}",
            get(move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                let isrcs = match id.as_str() {
                    R1_CONFLICT => vec![I_CONFLICT],
                    R_RIGHT => vec![I_RIGHT],
                    R_LEGACY => vec![I_LEGACY],
                    _ => Vec::new(),
                };
                Json(serde_json::json!({"id": id, "title": "Song", "isrcs": isrcs}))
            }),
        )
        .route(
            "/mb/recording",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let isrcs_of = |r: &str| match r {
                    R1_CONFLICT => vec![I_CONFLICT],
                    R_RIGHT => vec![I_RIGHT],
                    R_LEGACY => vec![I_LEGACY],
                    _ => Vec::new(),
                };
                let rows: Vec<_> = [R1_CONFLICT, R_RIGHT, R_LEGACY]
                    .into_iter()
                    .filter(|r| q["query"].contains(r) || isrcs_of(r).iter().any(|i| q["query"].contains(i)))
                    .map(|r| serde_json::json!({"id": r, "title": "Song", "isrcs": isrcs_of(r)}))
                    .collect();
                Json(serde_json::json!({"count": rows.len(), "recordings": rows}))
            }),
        )
        .route(
            "/mb/isrc/{isrc}",
            get(move |axum::extract::Path(isrc): axum::extract::Path<String>| async move {
                let rec = match isrc.as_str() {
                    I_CONFLICT => Some(R1_CONFLICT),
                    I_RIGHT => Some(R_RIGHT),
                    I_LEGACY => Some(R_LEGACY),
                    _ => None,
                };
                match rec {
                    Some(id) => (
                        StatusCode::OK,
                        Json(serde_json::json!({"isrc": isrc, "recordings": [{"id": id, "title": "Song"}]})),
                    ),
                    None => (StatusCode::NOT_FOUND, Json(serde_json::json!({}))),
                }
            }),
        )
        .route(
            "/v1/search",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let key = q.get("key").map(String::as_str).unwrap_or("");
                if key == format!("isrc:{I_CONFLICT}") {
                    return Json(serde_json::json!({
                        "items": [{
                            "id": "key-r2",
                            "uri": "https://open.spotify.com/track/keyr2sp",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Wrong R2 via key",
                            "site": "Spotify",
                            "mbid": R2_CONFLICT,
                            "also_on": [{"uri": "https://tidal.com/track/888002", "site": "TIDAL"}]
                        }],
                        "cursor": null,
                        "reach_truncated": false
                    }));
                }
                if key == format!("isrc:{I_RIGHT}") {
                    return Json(serde_json::json!({
                        "items": [{
                            "id": "key-r1",
                            "uri": "https://open.spotify.com/track/keyr1sp",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Right R1 via key",
                            "site": "Spotify",
                            "mbid": R_RIGHT,
                            "also_on": [{"uri": "https://music.apple.com/song/888003", "site": "Apple Music"}]
                        }],
                        "cursor": null,
                        "reach_truncated": false
                    }));
                }
                if key == format!("isrc:{I_UNKNOWN}") {
                    return Json(serde_json::json!({
                        "items": [{
                            "id": "key-unk",
                            "uri": "https://open.spotify.com/track/keyunksp",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Unknown-page R2 via key",
                            "site": "Spotify",
                            "mbid": R_UNKNOWN_CARD,
                            "also_on": [{"uri": "https://tidal.com/track/888004", "site": "TIDAL"}]
                        }],
                        "cursor": null,
                        "reach_truncated": false
                    }));
                }
                Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let legacy_ready_srv = legacy_ready_srv.clone();
                async move {
                    let uri = q["uri"].as_str();
                    if uri == format!("https://musicbrainz.org/isrc/{I_LEGACY}")
                        && legacy_ready_srv.load(SeqCst)
                    {
                        return (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "id": "isrc-legacy-ok",
                                "uri": uri,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Legacy Refreshed",
                                "site": "MusicBrainz",
                                "facts": {"mbid": R_LEGACY, "isrc": I_LEGACY},
                                "also_on": [{"uri": "https://open.spotify.com/track/legacyfreshsp", "site": "Spotify"}]
                            })),
                        );
                    }
                    if uri == format!("https://musicbrainz.org/isrc/{I_RIGHT}") {
                        return (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "id": "isrc-right-ok",
                                "uri": uri,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Right Card",
                                "site": "MusicBrainz",
                                "facts": {"mbid": R_RIGHT, "isrc": I_RIGHT},
                                "also_on": [
                                    {"uri": "https://open.spotify.com/track/keyr1sp", "site": "Spotify"},
                                    {"uri": "https://music.apple.com/song/888003", "site": "Apple Music"}
                                ]
                            })),
                        );
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                }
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
    *s.pinakes_reader.retry_after.lock().unwrap() = std::time::Duration::from_millis(30);
    for isrc in [I_CONFLICT, I_RIGHT, I_UNKNOWN, I_LEGACY] {
        crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{isrc}"), &[]);
    }
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    // 1. Store R2 result through `also_on_versions` while I_CONFLICT has no cached MB mapping yet,
    //    check read-back against R1_CONFLICT while R2 is still persisted in SQLite, then learn
    //    I_CONFLICT -> R1_CONFLICT and open R1_CONFLICT's page: neither answer nor read-back holds R2.
    let key_res =
        crate::discover::also_on_versions(&s, &format!("isrc:{I_CONFLICT}"), "pinakes.version.test.conflict")
            .await;
    assert!(!key_res.is_empty(), "precondition: search returned R2 cards");
    let bad_tidal = "https://tidal.com/track/888002";
    let bad_spotify = "https://open.spotify.com/track/keyr2sp";
    {
        let lib = s.library.lock().unwrap();
        let isrc_uri = format!("https://musicbrainz.org/isrc/{I_CONFLICT}");
        let filtered_before_mb = song_identity::known_song_links_for(&lib, &isrc_uri, Some(R1_CONFLICT));
        assert!(
            !filtered_before_mb
                .iter()
                .any(|l| l.url == bad_tidal || l.url == bad_spotify),
            "known_song_links_for with expected R1 must exclude R2 while row is still stored: {filtered_before_mb:?}"
        );
        song_identity::save_isrc_recordings(&lib, I_CONFLICT, &[R1_CONFLICT.into()]);
    }

    let (st, pg_r1, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{R1_CONFLICT}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_r1}");
    assert!(
        !sources(&pg_r1)
            .iter()
            .any(|(svc, _)| svc == "tidal" || svc == "spotify"),
        "R1 page must exclude R2 links stored via also_on_versions: {pg_r1}"
    );
    assert!(pg_r1["plays_from"].is_null(), "{pg_r1}");
    {
        let lib = s.library.lock().unwrap();
        let r1_uri = format!("https://musicbrainz.org/recording/{R1_CONFLICT}");
        let isrc_uri = format!("https://musicbrainz.org/isrc/{I_CONFLICT}");
        let r1_links = song_identity::known_song_links(&lib, &r1_uri);
        assert!(
            !r1_links
                .iter()
                .any(|l| l.url == bad_tidal || l.url == bad_spotify),
            "read-back for R1 must exclude R2 links: {r1_links:?}"
        );
        let isrc_links = song_identity::known_song_links(&lib, &isrc_uri);
        assert!(
            !isrc_links
                .iter()
                .any(|l| l.url == bad_tidal || l.url == bad_spotify),
            "read-back for ISRC (with R1 known) must exclude R2 links: {isrc_links:?}"
        );
    }
    // Re-calling `also_on_versions` with the SAME cache key once I_CONFLICT -> R1_CONFLICT is known
    // must reject the stale cached entry too.
    let after_known =
        crate::discover::also_on_versions(&s, &format!("isrc:{I_CONFLICT}"), "pinakes.version.test.conflict")
            .await;
    assert!(
        after_known.is_empty(),
        "also_on_versions must reject stale cached R2 once ISRC->R1 is known: {after_known:?}"
    );

    // 2. Normal case / right recording: card naming R_RIGHT shows Spotify & Apple Music on R_RIGHT's page,
    //    and cached `also_on_versions` hit still returns them when `sure_recording` matches.
    let right_key =
        crate::discover::also_on_versions(&s, &format!("isrc:{I_RIGHT}"), "pinakes.version.test.right").await;
    assert!(!right_key.is_empty(), "{right_key:?}");
    let (st, pg_right, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{R_RIGHT}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_right}");
    let right_svcs = sources(&pg_right);
    assert!(
        right_svcs.contains(&("spotify".into(), false))
            && right_svcs.contains(&("apple-music".into(), false)),
        "matching recording must still show Spotify & Apple Music: {pg_right}"
    );
    let right_cached =
        crate::discover::also_on_versions(&s, &format!("isrc:{I_RIGHT}"), "pinakes.version.test.right").await;
    assert!(
        !right_cached.is_empty(),
        "cached also_on_versions for matching R_RIGHT must still hit: {right_cached:?}"
    );

    // 3. Unknown recording page (`isrc-{I_UNKNOWN}` with no MB recording): still shows what it shows today.
    let unk_key =
        crate::discover::also_on_versions(&s, &format!("isrc:{I_UNKNOWN}"), "pinakes.version.test.unknown")
            .await;
    assert!(!unk_key.is_empty(), "{unk_key:?}");
    let (st, pg_unk, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/isrc-{I_UNKNOWN}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_unk}");
    assert!(
        sources(&pg_unk).contains(&("spotify".into(), false)),
        "page whose recording is unknown must still show ISRC links: {pg_unk}"
    );

    // 4. Legacy row stored earlier without a declared recording: not shown as sure while R_LEGACY
    //    is known, never deleted from SQLite, and re-asked normally once Pinakes answers.
    let legacy_isrc_uri = format!("https://musicbrainz.org/isrc/{I_LEGACY}");
    {
        let lib = s.library.lock().unwrap();
        song_identity::keep_song_links(
            &lib,
            &legacy_isrc_uri,
            "pinakes",
            vec![song_identity::SongLink {
                url: "https://open.spotify.com/track/legacyoldsp".into(),
                site: "Spotify".into(),
                maybe: false,
                from: "pinakes".into(),
            }],
        );
    }
    let (st, pg_leg_before, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{R_LEGACY}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_leg_before}");
    assert!(
        !sources(&pg_leg_before).iter().any(|(svc, _)| svc == "spotify"),
        "undeclared legacy row must not be shown as sure while page recording is known: {pg_leg_before}"
    );
    {
        let lib = s.library.lock().unwrap();
        let stored_raw = lib.get_setting(&format!("song.links.{legacy_isrc_uri}")).unwrap();
        assert!(
            stored_raw.as_deref().is_some_and(|v| v.contains("legacyoldsp")),
            "undeclared legacy row must never be deleted: {stored_raw:?}"
        );
    }
    // Once retry_after expires and Pinakes answers with a card naming R_LEGACY, normal refresh recovers it.
    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    legacy_ready.store(true, SeqCst);
    let (st, pg_leg_after, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{R_LEGACY}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_leg_after}");
    assert!(
        sources(&pg_leg_after).contains(&("spotify".into(), false)),
        "normal refresh after declared R_LEGACY card must recover Spotify link: {pg_leg_after}"
    );
}

#[tokio::test]
async fn bohemian_rhapsody_merged_mbid_was_fixtures_bring_links_to_page() {
    const BOH_CURRENT: &str = "759d23d2-f48b-4197-a364-d9e00aa27bed";
    const BOH_OLD: &str = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    const BOH_ISRC: &str = "GBUM71029604";

    let spotify_card: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-pubky/tests/fixtures/pinakes/music/card-spotify-track.json"
        ))
        .unwrap(),
    )
    .unwrap();
    let tidal_card: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-pubky/tests/fixtures/pinakes/music/card-tidal-track-bohemian.json"
        ))
        .unwrap(),
    )
    .unwrap();
    let spotify_detail: pm_pubky::pinakes::ResourceDetail =
        serde_json::from_value(spotify_card.clone()).unwrap();

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let mock = Router::new()
        .route(
            "/mb/recording/{id}",
            get(
                move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    let isrcs = if id == BOH_CURRENT {
                        vec![BOH_ISRC]
                    } else {
                        Vec::new()
                    };
                    Json(serde_json::json!({"id": id, "title": "Bohemian Rhapsody", "isrcs": isrcs}))
                },
            ),
        )
        .route(
            "/mb/isrc/{isrc}",
            get(
                move |axum::extract::Path(isrc): axum::extract::Path<String>| async move {
                    if isrc == BOH_ISRC {
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "isrc": isrc,
                                "recordings": [{"id": BOH_CURRENT, "title": "Bohemian Rhapsody"}]
                            })),
                        )
                    } else {
                        (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                    }
                },
            ),
        )
        .route(
            "/v1/search",
            get({
                let spotify_card = spotify_card.clone();
                let tidal_card = tidal_card.clone();
                move |Query(q): Query<HashMap<String, String>>| {
                    let spotify_card = spotify_card.clone();
                    let tidal_card = tidal_card.clone();
                    async move {
                        if q.get("key").map(String::as_str) == Some(&format!("isrc:{BOH_ISRC}")) {
                            return Json(serde_json::json!({
                                "items": [spotify_card, tidal_card],
                                "cursor": null,
                                "reach_truncated": false
                            }));
                        }
                        Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
                    }
                }
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                if q["uri"] == format!("https://musicbrainz.org/recording/{BOH_CURRENT}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "rec-boh-empty",
                            "uri": q["uri"],
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Bohemian Rhapsody",
                            "site": "MusicBrainz",
                            "also_on": []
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
    s.set_source_enabled("youtube", true).unwrap();
    s.set_source_enabled("deezer", true).unwrap();
    crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{BOH_ISRC}"), &[]);
    {
        let lib = s.library.lock().unwrap();
        song_identity::save_isrc_recordings(&lib, BOH_ISRC, &[BOH_CURRENT.into()]);
        song_identity::save_recording_isrcs(&lib, BOH_CURRENT, &[BOH_ISRC.into()]);
    }

    let key_links =
        crate::discover::also_on_versions(&s, &format!("isrc:{BOH_ISRC}"), "pinakes.version.test.boh").await;
    assert!(
        !key_links.is_empty(),
        "real merged-MBID fixture cards must produce also_on_versions links"
    );
    {
        let lib = s.library.lock().unwrap();
        assert!(
            song_identity::isrc_pinakes_links_fit(&lib, "pinakes-key", BOH_ISRC, Some(BOH_CURRENT)),
            "pinakes-key declaration must be stored and fit current MBID"
        );
        assert!(
            song_identity::isrc_pinakes_links_fit(&lib, "pinakes-key", BOH_ISRC, Some(BOH_OLD)),
            "pinakes-key declaration must fit merged old MBID"
        );
        assert!(
            song_identity::resource_matches_recording(&spotify_detail, BOH_CURRENT)
                && song_identity::resource_matches_recording(&spotify_detail, BOH_OLD),
            "ResourceDetail with mbid_was must match both current and merged old MBID"
        );
    }

    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();
    let (st, pg, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/mb-{BOH_CURRENT}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    let got = sources(&pg);
    assert!(
        got.contains(&("spotify".into(), false))
            && got.contains(&("youtube".into(), false))
            && got.contains(&("deezer".into(), false))
            && got.contains(&("tidal".into(), false)),
        "759d song page must show Spotify, YouTube, Deezer and TIDAL links from merged-MBID cards: {pg}"
    );
}

#[tokio::test]
async fn also_on_versions_caches_empty_and_rejected_answers_when_recording_is_known() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    const I_EMPTY: &str = "USEMP0000001";
    const R_EMPTY: &str = "11111111-1111-4111-8111-500000000001";
    const I_REJ: &str = "USREJ0000001";
    const R_REJ_KNOWN: &str = "11111111-1111-4111-8111-500000000002";
    const R_REJ_OTHER: &str = "22222222-2222-4222-8222-500000000003";

    let empty_calls = Arc::new(AtomicUsize::new(0));
    let rej_calls = Arc::new(AtomicUsize::new(0));

    let mock = Router::new()
        .route(
            "/v1/search",
            get({
                let empty_calls = empty_calls.clone();
                let rej_calls = rej_calls.clone();
                move |Query(q): Query<HashMap<String, String>>| {
                    let empty_calls = empty_calls.clone();
                    let rej_calls = rej_calls.clone();
                    async move {
                        let key = q.get("key").map(String::as_str).unwrap_or("");
                        if key == format!("isrc:{I_EMPTY}") {
                            empty_calls.fetch_add(1, SeqCst);
                            return Json(serde_json::json!({
                                "items": [],
                                "cursor": null,
                                "reach_truncated": false
                            }));
                        }
                        if key == format!("isrc:{I_REJ}") {
                            rej_calls.fetch_add(1, SeqCst);
                            return Json(serde_json::json!({
                                "items": [{
                                    "id": "key-rej",
                                    "uri": "https://open.spotify.com/track/rejsp",
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Other Song",
                                    "site": "Spotify",
                                    "mbid": R_REJ_OTHER,
                                    "also_on": [{"uri": "https://tidal.com/track/555001", "site": "TIDAL"}]
                                }],
                                "cursor": null,
                                "reach_truncated": false
                            }));
                        }
                        Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
                    }
                }
            }),
        )
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(serde_json::json!({}))) });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: base.clone(),
        nexus_base: base.clone(),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), None, pubky).await;
    s.set_contact("test@example.org").unwrap();
    {
        let lib = s.library.lock().unwrap();
        song_identity::save_isrc_recordings(&lib, I_EMPTY, &[R_EMPTY.into()]);
        song_identity::save_isrc_recordings(&lib, I_REJ, &[R_REJ_KNOWN.into()]);
    }

    assert!(
        crate::discover::also_on_versions(&s, &format!("isrc:{I_EMPTY}"), "pinakes.version.test.empty")
            .await
            .is_empty()
    );
    assert!(
        crate::discover::also_on_versions(&s, &format!("isrc:{I_EMPTY}"), "pinakes.version.test.empty")
            .await
            .is_empty()
    );
    assert_eq!(
        empty_calls.load(SeqCst),
        1,
        "two also_on_versions calls with empty answer must search Pinakes once"
    );

    assert!(
        crate::discover::also_on_versions(&s, &format!("isrc:{I_REJ}"), "pinakes.version.test.rej")
            .await
            .is_empty()
    );
    assert!(
        crate::discover::also_on_versions(&s, &format!("isrc:{I_REJ}"), "pinakes.version.test.rej")
            .await
            .is_empty()
    );
    assert_eq!(
        rej_calls.load(SeqCst),
        1,
        "two also_on_versions calls with rejected answer must search Pinakes once"
    );
}

#[tokio::test]
async fn owned_isrc_track_with_conflicting_pinakes_card_still_plays_from_library() {
    const I_OWNED: &str = "USOWN0000001";
    const R1_OWNED: &str = "11111111-1111-4111-8111-600000000001";
    const R2_CONFLICT: &str = "22222222-2222-4222-8222-600000000002";

    let mock = Router::new()
        .route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                if uri == format!("https://musicbrainz.org/isrc/{I_OWNED}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "isrc-owned-conflict",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Owned Song",
                            "site": "MusicBrainz",
                            "facts": {"mbid": R2_CONFLICT, "isrc": I_OWNED},
                            "also_on": [{"uri": "https://tidal.com/track/999666", "site": "TIDAL"}]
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

    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    let isrc = pm_model::Isrc::parse(I_OWNED).unwrap();
    let owned_id = {
        let lib = s.library.lock().unwrap();
        song_identity::save_isrc_recordings(&lib, I_OWNED, &[R1_OWNED.into()]);
        let mut t = untagged_track(dir.path().join("owned.flac"), "Owned Song", "Artist");
        t.isrc = Some(isrc.clone());
        t.canonical = Some((
            pm_model::MusicUri::Isrc { isrc: isrc.clone() },
            pm_model::Confidence::TaggedIsrc,
        ));
        lib.upsert_track(&t).unwrap().0
    };

    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();
    let target = format!("https://musicbrainz.org/isrc/{I_OWNED}");
    let (st, plan, _) = send_as(
        &app,
        "GET",
        &format!("/v1/discover/play?uri={target}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{plan}");
    assert_eq!(
        plan["plays_from"]["service"].as_str(),
        Some("library"),
        "owned ISRC file with conflicting Pinakes card must still plan library: {plan}"
    );
    assert_eq!(plan["track_ids"], serde_json::json!([owned_id]), "{plan}");
}

#[tokio::test]
async fn isrc_page_and_play_drop_conflicting_tidal_link_with_and_without_own_file() {
    const I_NOFILE: &str = "USCNF0000001";
    const I_OWN: &str = "USCNF0000002";
    const R1: &str = "11111111-1111-4111-8111-700000000001";
    const R2_WRONG: &str = "22222222-2222-4222-8222-700000000002";

    let mock = Router::new()
        .route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
            }),
        )
        .route("/tracks", get(|| async { Json(serde_json::json!({"data": []})) }))
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                let tidal_id = if uri == format!("https://musicbrainz.org/isrc/{I_NOFILE}") {
                    Some("999001")
                } else if uri == format!("https://musicbrainz.org/isrc/{I_OWN}") {
                    Some("999002")
                } else {
                    None
                };
                if let Some(tid) = tidal_id {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": format!("card-{tid}"),
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Wrong Recording",
                            "site": "MusicBrainz",
                            "facts": {"mbid": R2_WRONG},
                            "also_on": [{"uri": format!("https://tidal.com/track/{tid}"), "site": "TIDAL"}]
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

    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    for isrc in [I_NOFILE, I_OWN] {
        crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{isrc}"), &[]);
    }
    let isrc_own = pm_model::Isrc::parse(I_OWN).unwrap();
    let owned_id = {
        let lib = s.library.lock().unwrap();
        // Prefer TIDAL over library so any leaked TIDAL link would win Play.
        lib.set_setting("me.prefs", r#"{"play_order":["tidal","library"]}"#)
            .unwrap();
        song_identity::save_isrc_recordings(&lib, I_NOFILE, &[R1.into()]);
        song_identity::save_isrc_recordings(&lib, I_OWN, &[R1.into()]);
        song_identity::keep_song_links(
            &lib,
            &format!("https://musicbrainz.org/recording/{R2_WRONG}"),
            "pinakes",
            vec![song_identity::SongLink {
                url: "https://tidal.com/track/999099".into(),
                site: "TIDAL".into(),
                maybe: false,
                from: "pinakes".into(),
            }],
        );
        let mut t = untagged_track(dir.path().join("owned.flac"), "Owned Song", "Artist");
        t.isrc = Some(isrc_own.clone());
        t.canonical = Some((
            pm_model::MusicUri::Isrc { isrc: isrc_own },
            pm_model::Confidence::TaggedIsrc,
        ));
        lib.upsert_track(&t).unwrap().0
    };

    let app = router(s.clone());
    // 1. Without an own file: conflicting TIDAL link is absent on song page, discover/item, and Play.
    let nofile_uri = format!("https://musicbrainz.org/isrc/{I_NOFILE}");
    let (st, pg, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/isrc-{I_NOFILE}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert!(
        !sources(&pg).iter().any(|(svc, _)| svc == "tidal"),
        "conflicting TIDAL link must be absent on song page without own file: {pg}"
    );
    assert!(pg["plays_from"].is_null(), "{pg}");
    assert_eq!(pg["song_uri"], nofile_uri, "{pg}");

    let (st, item, _) = send_as(
        &app,
        "GET",
        &format!("/v1/discover/item?uri={nofile_uri}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{item}");
    assert!(
        !item["item"]["also_on"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["source"] == "tidal"),
        "conflicting TIDAL link must be absent on discover/item without own file: {item}"
    );
    assert!(item["item"]["plays_from"].is_null(), "{item}");

    let (st, plan, _) = send_as(
        &app,
        "GET",
        &format!("/v1/discover/play?uri={nofile_uri}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{plan}");
    assert!(
        plan["plays_from"].is_null(),
        "Play must not choose conflicting TIDAL link without own file: {plan}"
    );
    assert!(plan["items"].as_array().is_none_or(|a| a.is_empty()), "{plan}");

    // 2. With an own file (and TIDAL ranked above library): conflicting TIDAL link is absent, Play picks library.
    let own_uri = format!("https://musicbrainz.org/isrc/{I_OWN}");
    let (st, pg_own, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/isrc-{I_OWN}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_own}");
    assert!(
        !sources(&pg_own).iter().any(|(svc, _)| svc == "tidal"),
        "conflicting TIDAL link must be absent on song page with own file: {pg_own}"
    );
    assert_eq!(pg_own["plays_from"]["service"], "library", "{pg_own}");

    let (st, item_own, _) = send_as(
        &app,
        "GET",
        &format!("/v1/discover/item?uri={own_uri}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{item_own}");
    assert!(
        !item_own["item"]["also_on"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["source"] == "tidal"),
        "conflicting TIDAL link must be absent on discover/item with own file: {item_own}"
    );
    assert_eq!(item_own["item"]["plays_from"]["service"], "library", "{item_own}");

    let (st, plan_own, _) = send_as(
        &app,
        "GET",
        &format!("/v1/discover/play?uri={own_uri}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{plan_own}");
    assert_eq!(
        plan_own["plays_from"]["service"], "library",
        "Play must choose library over conflicting TIDAL link: {plan_own}"
    );
    assert_eq!(plan_own["track_ids"], serde_json::json!([owned_id]), "{plan_own}");
    assert!(
        plan_own["items"].as_array().is_none_or(|a| a.is_empty()),
        "{plan_own}"
    );
}

#[tokio::test]
async fn detail_item_gates_ambiguous_and_keeps_fitting_or_undecided_links() {
    const I_MULTI_CARD: &str = "USMLT0000001";
    const I_MULTI_MB: &str = "USMLT0000002";
    const I_FIT: &str = "USFIT0000001";
    const I_UNDECIDED: &str = "USUND0000001";
    const R1: &str = "11111111-1111-4111-8111-800000000001";
    const R2: &str = "22222222-2222-4222-8222-800000000002";

    let mock = Router::new()
        .route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
            }),
        )
        .route(
            "/tracks",
            get(|| async { Json(serde_json::json!({"data": []})) }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                if uri == format!("https://musicbrainz.org/isrc/{I_MULTI_CARD}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-multi-card",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Multi Card",
                            "site": "MusicBrainz",
                            "facts": {"mbid": R1},
                            "also_on": [
                                {"uri": format!("https://musicbrainz.org/recording/{R2}"), "site": "MusicBrainz"},
                                {"uri": "https://tidal.com/track/999003", "site": "TIDAL"}
                            ]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{I_MULTI_MB}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-multi-mb",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Multi MB",
                            "site": "MusicBrainz",
                            "facts": {"mbid": R1},
                            "also_on": [{"uri": "https://tidal.com/track/999004", "site": "TIDAL"}]
                        })),
                    );
                }
                if uri == "https://open.spotify.com/track/11111111111111ambig999" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-ambig-sp",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Ambig Spotify",
                            "site": "Spotify",
                            "facts": {"mbid": R1},
                            "also_on": [
                                {"uri": format!("https://musicbrainz.org/recording/{R2}"), "site": "MusicBrainz"},
                                {"uri": "https://tidal.com/track/999005", "site": "TIDAL"}
                            ]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{I_FIT}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-fit",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Fitting Song",
                            "site": "MusicBrainz",
                            "facts": {"mbid": R1},
                            "also_on": [{"uri": "https://tidal.com/track/999006", "site": "TIDAL"}]
                        })),
                    );
                }
                if uri == format!("https://musicbrainz.org/isrc/{I_UNDECIDED}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-undecided",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Undecided ISRC",
                            "site": "MusicBrainz",
                            "also_on": [{"uri": "https://tidal.com/track/999007", "site": "TIDAL"}]
                        })),
                    );
                }
                if uri == "https://open.spotify.com/track/11111111111111plain999" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-plain-sp",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Plain Spotify",
                            "site": "Spotify",
                            "also_on": [{"uri": "https://tidal.com/track/999008", "site": "TIDAL"}]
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

    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    for isrc in [I_MULTI_CARD, I_MULTI_MB, I_FIT, I_UNDECIDED] {
        crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{isrc}"), &[]);
    }
    {
        let lib = s.library.lock().unwrap();
        song_identity::save_isrc_recordings(&lib, I_MULTI_MB, &[R1.into(), R2.into()]);
        song_identity::save_isrc_recordings(&lib, I_FIT, &[R1.into()]);
    }

    let app = router(s.clone());
    // 1. Ambiguous ISRC card (declares several recordings), multi-MB ISRC card, and ambiguous non-ISRC card drop links.
    for (page_id, uri, label) in [
        (
            format!("isrc-{I_MULTI_CARD}"),
            format!("https://musicbrainz.org/isrc/{I_MULTI_CARD}"),
            "ISRC card with several recordings",
        ),
        (
            format!("isrc-{I_MULTI_MB}"),
            format!("https://musicbrainz.org/isrc/{I_MULTI_MB}"),
            "ISRC mapped to several recordings in MusicBrainz",
        ),
        (
            "spotify-11111111111111ambig999".to_string(),
            "https://open.spotify.com/track/11111111111111ambig999".to_string(),
            "non-ISRC card with several recordings",
        ),
    ] {
        let (st, pg, _) = send_as(
            &app,
            "GET",
            &format!("/v1/item/song/{page_id}"),
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {pg}");
        assert!(
            !sources(&pg).iter().any(|(svc, _)| svc == "tidal"),
            "{label} must give no TIDAL link on song page: {pg}"
        );

        let (st, item, _) = send_as(
            &app,
            "GET",
            &format!("/v1/discover/item?uri={uri}"),
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {item}");
        assert!(
            item["item"]["also_on"].as_array().unwrap().is_empty(),
            "{label} must give no also_on links on discover/item: {item}"
        );

        let (st, plan, _) = send_as(
            &app,
            "GET",
            &format!("/v1/discover/play?uri={uri}"),
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {plan}");
        assert!(
            plan["plays_from"].is_null(),
            "{label} must not choose a TIDAL link on Play: {plan}"
        );
    }

    // 2. Fitting ISRC card, undecided ISRC card (MB not known yet), and non-ISRC card with no recording keep their links.
    for (page_id, uri, tidal_id, label) in [
        (
            format!("isrc-{I_FIT}"),
            format!("https://musicbrainz.org/isrc/{I_FIT}"),
            "999006",
            "fitting ISRC card",
        ),
        (
            format!("isrc-{I_UNDECIDED}"),
            format!("https://musicbrainz.org/isrc/{I_UNDECIDED}"),
            "999007",
            "ISRC card without MusicBrainz mapping",
        ),
        (
            "spotify-11111111111111plain999".to_string(),
            "https://open.spotify.com/track/11111111111111plain999".to_string(),
            "999008",
            "non-ISRC card without recording",
        ),
    ] {
        let (st, pg, _) = send_as(
            &app,
            "GET",
            &format!("/v1/item/song/{page_id}"),
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {pg}");
        assert!(
            sources(&pg).contains(&("tidal".into(), false)),
            "{label} must keep TIDAL link on song page: {pg}"
        );

        let (st, item, _) = send_as(
            &app,
            "GET",
            &format!("/v1/discover/item?uri={uri}"),
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {item}");
        assert!(
            item["item"]["also_on"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["source"] == "tidal"),
            "{label} must keep TIDAL link on discover/item: {item}"
        );

        let (st, plan, _) = send_as(
            &app,
            "GET",
            &format!("/v1/discover/play?uri={uri}"),
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {plan}");
        assert_eq!(
            plan["plays_from"]["service"], "tidal",
            "{label} must keep TIDAL on Play: {plan}"
        );
        assert_eq!(
            plan["items"][0]["uri"],
            format!("tidal:track:{tidal_id}"),
            "{label}: {plan}"
        );
    }
}

#[tokio::test]
async fn tidal_and_qobuz_with_unknown_isrc_name_each_other_from_both_sides() {
    const I_UNK: &str = "USUNK0000001";
    const TIDAL_ID: &str = "90101";
    const QOBUZ_ID: &str = "90201";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let mock = Router::new()
        .route(
            "/mb/recording",
            get(|| async { Json(serde_json::json!({"count": 0, "recordings": []})) }),
        )
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let found = (q.get("filter[isrc]").map(String::as_str) == Some(I_UNK)).then(|| {
                    serde_json::json!({
                        "id": TIDAL_ID,
                        "type": "tracks",
                        "attributes": {"title": "Unknown Song", "isrc": I_UNK, "duration": "PT3M"}
                    })
                });
                Json(serde_json::json!({"data": found.into_iter().collect::<Vec<_>>()}))
            }),
        )
        .route(
            "/tracks/{id}",
            get(
                move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    if id == TIDAL_ID {
                        return (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "data": {
                                    "id": TIDAL_ID,
                                    "type": "tracks",
                                    "attributes": {"title": "Unknown Song", "isrc": I_UNK, "duration": "PT3M"}
                                }
                            })),
                        );
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                },
            ),
        )
        .route(
            "/track/search",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let items = if q.get("query").map(String::as_str) == Some(I_UNK) {
                    vec![serde_json::json!({
                        "id": 90201u64,
                        "title": "Unknown Song",
                        "isrc": I_UNK,
                        "streamable": true,
                        "duration": 180,
                        "album": {"id": "a1", "title": "Album"}
                    })]
                } else {
                    Vec::new()
                };
                Json(serde_json::json!({"tracks": {"items": items}}))
            }),
        )
        .route(
            "/track/get",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                if q.get("track_id").map(String::as_str) == Some(QOBUZ_ID) {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": 90201u64,
                            "title": "Unknown Song",
                            "isrc": I_UNK,
                            "performer": {"name": "Artist"},
                            "duration": 180,
                            "album": {"id": "a1", "title": "Album"}
                        })),
                    );
                }
                (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let u = q.get("uri").map(String::as_str).unwrap_or("");
                if u == format!("https://tidal.com/track/{TIDAL_ID}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "card-t",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Unknown Song",
                            "artist": "Artist",
                            "isrc": I_UNK,
                            "site": "TIDAL"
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
    let mode = serde_json::json!({
        "enabled": true,
        "quality": "max",
        "session": {"token": "t-anna", "user_id": "t-anna", "hires": true}
    })
    .to_string();
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode)
            .unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
    }
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    let (st, pg_t, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/tidal-{TIDAL_ID}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_t}");
    assert!(
        sources(&pg_t).contains(&("qobuz".into(), false)),
        "TIDAL song page must name Qobuz: {pg_t}"
    );

    let qobuz_url = format!("https://open.qobuz.com/track/{QOBUZ_ID}");
    let qobuz_pid = pm_sources::pages::page_id(&qobuz_url);
    let (st, pg_q, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{qobuz_pid}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_q}");
    assert!(
        sources(&pg_q).contains(&("tidal".into(), false)),
        "Qobuz song page must name TIDAL: {pg_q}"
    );

    let body = serde_json::json!({
        "uris": [format!("https://tidal.com/track/{TIDAL_ID}"), qobuz_url]
    });
    let (st, rows, _) = send_as(&app, "POST", "/v1/discover/describe", Some(&tok), &[], Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{rows}");
    assert!(
        sources(&rows[0]).contains(&("qobuz".into(), false)),
        "TIDAL row must name Qobuz: {}",
        rows[0]
    );
    assert!(
        sources(&rows[1]).contains(&("tidal".into(), false)),
        "Qobuz row must name TIDAL: {}",
        rows[1]
    );
}

#[tokio::test]
async fn tidal_and_qobuz_name_each_other_when_pinakes_names_recording_without_mb_isrc() {
    const I_MOBY: &str = "USMOB0000001";
    const R_MOBY: &str = "33333333-3333-4333-8333-333333333301";
    const TIDAL_ID: &str = "241848652";
    const QOBUZ_ID: &str = "385581550";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let mock = Router::new()
        .route(
            "/mb/recording",
            get(|| async { Json(serde_json::json!({"count": 0, "recordings": []})) }),
        )
        .route(
            "/mb/recording/{id}",
            get(
                |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    Json(serde_json::json!({"id": id, "title": "Porcelain", "isrcs": []}))
                },
            ),
        )
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let found = (q.get("filter[isrc]").map(String::as_str) == Some(I_MOBY)).then(|| {
                    serde_json::json!({
                        "id": TIDAL_ID,
                        "type": "tracks",
                        "attributes": {"title": "Porcelain", "isrc": I_MOBY, "duration": "PT4M"}
                    })
                });
                Json(serde_json::json!({"data": found.into_iter().collect::<Vec<_>>()}))
            }),
        )
        .route(
            "/tracks/{id}",
            get(
                move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    if id == TIDAL_ID {
                        return (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "data": {
                                    "id": TIDAL_ID,
                                    "type": "tracks",
                                    "attributes": {"title": "Porcelain", "isrc": I_MOBY, "duration": "PT4M"}
                                }
                            })),
                        );
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                },
            ),
        )
        .route(
            "/track/search",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let items = if q.get("query").map(String::as_str) == Some(I_MOBY) {
                    vec![serde_json::json!({
                        "id": 385581550u64,
                        "title": "Porcelain",
                        "isrc": I_MOBY,
                        "streamable": true,
                        "duration": 240,
                        "album": {"id": "a1", "title": "Play"}
                    })]
                } else {
                    Vec::new()
                };
                Json(serde_json::json!({"tracks": {"items": items}}))
            }),
        )
        .route(
            "/track/get",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                if q.get("track_id").map(String::as_str) == Some(QOBUZ_ID) {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": 385581550u64,
                            "title": "Porcelain",
                            "isrc": I_MOBY,
                            "performer": {"name": "Moby"},
                            "duration": 240,
                            "album": {"id": "a1", "title": "Play"}
                        })),
                    );
                }
                (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let u = q.get("uri").map(String::as_str).unwrap_or("");
                if u == format!("https://tidal.com/track/{TIDAL_ID}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "card-moby",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Porcelain",
                            "artist": "Moby",
                            "mbid": R_MOBY,
                            "site": "TIDAL",
                            "also_on": [{"uri": "https://open.spotify.com/track/moby01", "site": "Spotify"}]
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
    let mode = serde_json::json!({
        "enabled": true,
        "quality": "max",
        "session": {"token": "t-anna", "user_id": "t-anna", "hires": true}
    })
    .to_string();
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode)
            .unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
    }
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    let (st, pg_t, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/tidal-{TIDAL_ID}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_t}");
    assert_eq!(
        pg_t["song_uri"],
        format!("https://musicbrainz.org/recording/{R_MOBY}"),
        "{pg_t}"
    );
    let got_t = sources(&pg_t);
    assert!(
        got_t.contains(&("qobuz".into(), false)),
        "Moby TIDAL page must ask and name Qobuz: {pg_t}"
    );
    assert!(
        got_t.contains(&("spotify".into(), false)),
        "Pinakes links must stay: {pg_t}"
    );

    let qobuz_url = format!("https://open.qobuz.com/track/{QOBUZ_ID}");
    let qobuz_pid = pm_sources::pages::page_id(&qobuz_url);
    let (st, pg_q, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{qobuz_pid}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_q}");
    assert!(
        sources(&pg_q).contains(&("tidal".into(), false)),
        "Qobuz page must name TIDAL: {pg_q}"
    );

    let body = serde_json::json!({
        "uris": [format!("https://tidal.com/track/{TIDAL_ID}"), qobuz_url]
    });
    let (st, rows, _) = send_as(&app, "POST", "/v1/discover/describe", Some(&tok), &[], Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{rows}");
    assert!(
        sources(&rows[0]).contains(&("qobuz".into(), false)),
        "{}",
        rows[0]
    );
    assert!(
        sources(&rows[1]).contains(&("tidal".into(), false)),
        "{}",
        rows[1]
    );
}

#[tokio::test]
async fn service_down_once_and_legacy_empty_caches_recover_on_next_view() {
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

    const I_RCV: &str = "USRCV0000001";
    const I_LEG: &str = "USLEG0000001";
    const TIDAL_RCV: &str = "90301";
    const QOBUZ_RCV: &str = "90401";
    const TIDAL_LEG: &str = "90302";
    const QOBUZ_LEG: &str = "90402";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let qobuz_down = Arc::new(AtomicBool::new(true));
    let qobuz_down_search = qobuz_down.clone();
    let qobuz_down_get = qobuz_down.clone();

    let mock = Router::new()
        .route(
            "/mb/recording",
            get(|| async { Json(serde_json::json!({"count": 0, "recordings": []})) }),
        )
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let id = match q.get("filter[isrc]").map(String::as_str) {
                    Some(I_RCV) => Some((TIDAL_RCV, I_RCV)),
                    Some(I_LEG) => Some((TIDAL_LEG, I_LEG)),
                    _ => None,
                };
                let data: Vec<_> = id
                    .into_iter()
                    .map(|(tid, isrc)| {
                        serde_json::json!({
                            "id": tid,
                            "type": "tracks",
                            "attributes": {"title": "Recover", "isrc": isrc, "duration": "PT3M"}
                        })
                    })
                    .collect();
                Json(serde_json::json!({"data": data}))
            }),
        )
        .route(
            "/tracks/{id}",
            get(
                move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    let isrc = match id.as_str() {
                        TIDAL_RCV => Some(I_RCV),
                        TIDAL_LEG => Some(I_LEG),
                        _ => None,
                    };
                    if let Some(isrc) = isrc {
                        return (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "data": {
                                    "id": id,
                                    "type": "tracks",
                                    "attributes": {"title": "Recover", "isrc": isrc, "duration": "PT3M"}
                                }
                            })),
                        );
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                },
            ),
        )
        .route(
            "/track/search",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let down = qobuz_down_search.load(SeqCst);
                async move {
                    if down {
                        return (
                            StatusCode::SERVICE_UNAVAILABLE,
                            Json(serde_json::json!({"message": "down"})),
                        );
                    }
                    let items = match q.get("query").map(String::as_str) {
                        Some(I_RCV) => vec![serde_json::json!({
                            "id": 90401u64, "title": "Recover", "isrc": I_RCV,
                            "streamable": true, "duration": 180, "album": {"id": "a1", "title": "A"}
                        })],
                        Some(I_LEG) => vec![serde_json::json!({
                            "id": 90402u64, "title": "Legacy", "isrc": I_LEG,
                            "streamable": true, "duration": 180, "album": {"id": "a2", "title": "A"}
                        })],
                        _ => Vec::new(),
                    };
                    (
                        StatusCode::OK,
                        Json(serde_json::json!({"tracks": {"items": items}})),
                    )
                }
            }),
        )
        .route(
            "/track/get",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let down = qobuz_down_get.load(SeqCst);
                async move {
                    if down {
                        return (
                            StatusCode::SERVICE_UNAVAILABLE,
                            Json(serde_json::json!({"message": "down"})),
                        );
                    }
                    let qid = q.get("track_id").map(String::as_str);
                    let row = match qid {
                        Some(QOBUZ_RCV) => Some((90401u64, I_RCV)),
                        Some(QOBUZ_LEG) => Some((90402u64, I_LEG)),
                        _ => None,
                    };
                    if let Some((num, isrc)) = row {
                        return (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "id": num, "title": "Song", "isrc": isrc,
                                "performer": {"name": "Artist"}, "duration": 180,
                                "album": {"id": "a1", "title": "A"}
                            })),
                        );
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                }
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let u = q.get("uri").map(String::as_str).unwrap_or("");
                if u == format!("https://open.qobuz.com/track/{QOBUZ_RCV}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "card-q-no-isrc",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Recover",
                            "site": "Qobuz"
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
    let mode = serde_json::json!({
        "enabled": true,
        "quality": "max",
        "session": {"token": "t-anna", "user_id": "t-anna", "hires": true}
    })
    .to_string();
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode)
            .unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
    }
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    // 1. Qobuz down on first view + Pinakes card without ISRC during schedule_missing
    let (st, first_pg, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/tidal-{TIDAL_RCV}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{first_pg}");
    assert!(!sources(&first_pg).contains(&("qobuz".into(), false)));

    let q_link = format!("https://open.qobuz.com/track/{QOBUZ_RCV}");
    song_identity::schedule_missing(&s, vec![q_link.clone()], true);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    {
        let lib = s.library.lock().unwrap();
        assert!(
            !song_identity::cached_link_identity(&lib, &q_link).no_isrc_checked,
            "failed service ISRC lookup must not be saved as id.no_isrc_at"
        );
    }

    // 2. Qobuz comes back up: very next view recovers Qobuz
    qobuz_down.store(false, SeqCst);
    let (st, second_pg, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/tidal-{TIDAL_RCV}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{second_pg}");
    assert!(
        sources(&second_pg).contains(&("qobuz".into(), false)),
        "next view after service recovery must show Qobuz: {second_pg}"
    );

    // 3. Pre-existing legacy empty entries in SQLite stop counting automatically
    {
        let lib = s.library.lock().unwrap();
        let now = pm_library::db::now_unix();
        lib.set_setting(
            &format!("tidal.version.isrc.US.{I_LEG}"),
            &serde_json::json!([now, []]).to_string(),
        )
        .unwrap();
        lib.set_setting(
            &format!("person.{anna}.qobuz.version.isrc.person.{anna}.t-anna..{I_LEG}"),
            &serde_json::json!([now, []]).to_string(),
        )
        .unwrap();
        lib.set_setting(
            &format!("id.no_isrc_at.https://tidal.com/track/{TIDAL_LEG}"),
            &now.to_string(),
        )
        .unwrap();
        lib.set_setting(&format!("isrc.of.qobuz.{QOBUZ_LEG}"), "")
            .unwrap();
    }
    let (st, leg_t, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/tidal-{TIDAL_LEG}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{leg_t}");
    assert!(
        sources(&leg_t).contains(&("qobuz".into(), false)),
        "legacy empty Qobuz ISRC cache must stop counting: {leg_t}"
    );
    let leg_q_pid = pm_sources::pages::page_id(&format!("https://open.qobuz.com/track/{QOBUZ_LEG}"));
    let (st, leg_q, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/{leg_q_pid}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{leg_q}");
    assert!(
        sources(&leg_q).contains(&("tidal".into(), false)),
        "legacy empty TIDAL ISRC cache and empty isrc.of must stop counting: {leg_q}"
    );
}

#[tokio::test]
async fn multi_recording_isrc_and_conflicting_card_stay_rejected_even_with_service_isrc() {
    const I_MULTI: &str = "USMUL0000001";
    const I_CONFLICT: &str = "USCON0000002";
    const R_A: &str = "44444444-4444-4444-8444-444444444401";
    const R_B: &str = "44444444-4444-4444-8444-444444444402";
    const R_CARD: &str = "44444444-4444-4444-8444-444444444403";
    const R_OTHER: &str = "44444444-4444-4444-8444-444444444404";
    const TIDAL_MULTI: &str = "90501";
    const TIDAL_CONF: &str = "90502";

    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let mock = Router::new()
        .route(
            "/mb/recording",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let query = q.get("query").map(String::as_str).unwrap_or("");
                let mut rows = Vec::new();
                if query.contains(I_MULTI) {
                    rows.push(serde_json::json!({"id": R_A, "title": "Multi A", "isrcs": [I_MULTI]}));
                    rows.push(serde_json::json!({"id": R_B, "title": "Multi B", "isrcs": [I_MULTI]}));
                }
                if query.contains(I_CONFLICT) {
                    rows.push(serde_json::json!({"id": R_OTHER, "title": "Other", "isrcs": [I_CONFLICT]}));
                }
                if query.contains(R_A) && !query.contains(I_MULTI) {
                    rows.push(serde_json::json!({"id": R_A, "title": "Multi A", "isrcs": [I_MULTI]}));
                }
                if query.contains(R_CARD) {
                    rows.push(serde_json::json!({"id": R_CARD, "title": "Card Song", "isrcs": []}));
                }
                Json(serde_json::json!({"count": rows.len(), "recordings": rows}))
            }),
        )
        .route(
            "/mb/recording/{id}",
            get(
                |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    Json(serde_json::json!({"id": id, "title": "Song", "isrcs": []}))
                },
            ),
        )
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks/{id}",
            get(
                move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    let isrc = match id.as_str() {
                        TIDAL_MULTI => Some(I_MULTI),
                        TIDAL_CONF => Some(I_CONFLICT),
                        _ => None,
                    };
                    if let Some(isrc) = isrc {
                        return (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "data": {
                                    "id": id,
                                    "type": "tracks",
                                    "attributes": {"title": "Track", "isrc": isrc, "duration": "PT3M"}
                                }
                            })),
                        );
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({})))
                },
            ),
        )
        .route(
            "/track/search",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let items = match q.get("query").map(String::as_str) {
                    Some(I_MULTI) => vec![serde_json::json!({
                        "id": 90601u64, "title": "Multi", "isrc": I_MULTI,
                        "streamable": true, "duration": 180, "album": {"id": "a1", "title": "A"}
                    })],
                    Some(I_CONFLICT) => vec![serde_json::json!({
                        "id": 90602u64, "title": "Conflict", "isrc": I_CONFLICT,
                        "streamable": true, "duration": 180, "album": {"id": "a2", "title": "A"}
                    })],
                    _ => Vec::new(),
                };
                Json(serde_json::json!({"tracks": {"items": items}}))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let u = q.get("uri").map(String::as_str).unwrap_or("");
                if u == format!("https://tidal.com/track/{TIDAL_MULTI}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "card-multi", "uri": u, "status": "ok", "type": "MusicRecording",
                            "name": "Multi", "mbid": R_A, "site": "TIDAL"
                        })),
                    );
                }
                if u == format!("https://tidal.com/track/{TIDAL_CONF}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "card-conf", "uri": u, "status": "ok", "type": "MusicRecording",
                            "name": "Card Song", "mbid": R_CARD, "site": "TIDAL"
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
    let mode = serde_json::json!({
        "enabled": true,
        "quality": "max",
        "session": {"token": "t-anna", "user_id": "t-anna", "hires": true}
    })
    .to_string();
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode)
            .unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
    }
    let app = router(s.clone());
    let tok = accounts::mint(&s, anna).unwrap();

    let (st, pg_m, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/tidal-{TIDAL_MULTI}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_m}");
    assert!(
        !sources(&pg_m).contains(&("qobuz".into(), false)),
        "multi-recording ISRC must still give no Qobuz link: {pg_m}"
    );

    let (st, pg_c, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/tidal-{TIDAL_CONF}"),
        Some(&tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg_c}");
    assert!(
        !sources(&pg_c).contains(&("qobuz".into(), false)),
        "ISRC belonging to a different MB recording must not link Qobuz onto R_CARD page: {pg_c}"
    );
}

#[tokio::test]
async fn known_isrc_with_claim_free_card_keeps_links_on_page_item_and_play() {
    const I_KNOWN_EMPTY: &str = "USCLM0000001";
    const R1: &str = "11111111-1111-4111-8111-900000000001";

    let mock = Router::new()
        .route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
            }),
        )
        .route("/tracks", get(|| async { Json(serde_json::json!({"data": []})) }))
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                if uri == format!("https://musicbrainz.org/isrc/{I_KNOWN_EMPTY}") {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-known-empty",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Claim Free Known ISRC",
                            "site": "MusicBrainz",
                            "facts": {"isrc": I_KNOWN_EMPTY},
                            "also_on": [{"uri": "https://tidal.com/track/999101", "site": "TIDAL"}]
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

    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    crate::tidal::cache_put(&s, &format!("deezer.version.isrc.{I_KNOWN_EMPTY}"), &[]);
    {
        let lib = s.library.lock().unwrap();
        song_identity::save_isrc_recordings(&lib, I_KNOWN_EMPTY, &[R1.into()]);
    }

    let app = router(s.clone());
    let uri = format!("https://musicbrainz.org/isrc/{I_KNOWN_EMPTY}");

    let (st, pg, _) = send_as(
        &app,
        "GET",
        &format!("/v1/item/song/isrc-{I_KNOWN_EMPTY}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert!(
        sources(&pg).contains(&("tidal".into(), false)),
        "claim-free card for known ISRC must keep TIDAL link on song page: {pg}"
    );
    assert_eq!(pg["song_uri"], uri, "{pg}");
    assert_eq!(pg["plays_from"]["service"], "tidal", "{pg}");
    assert!(
        pg["about"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["label"] == "ISRC" && f["value"] == I_KNOWN_EMPTY),
        "claim-free card for known ISRC must keep ISRC fact on song page: {pg}"
    );

    let (st, item, _) = send_as(
        &app,
        "GET",
        &format!("/v1/discover/item?uri={uri}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{item}");
    assert!(
        item["item"]["also_on"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["source"] == "tidal"),
        "claim-free card for known ISRC must keep TIDAL link on discover/item: {item}"
    );
    assert_eq!(item["item"]["plays_from"]["service"], "tidal", "{item}");

    let (st, plan, _) = send_as(
        &app,
        "GET",
        &format!("/v1/discover/play?uri={uri}"),
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{plan}");
    assert_eq!(
        plan["plays_from"]["service"], "tidal",
        "claim-free card for known ISRC must keep TIDAL on Play: {plan}"
    );
    assert_eq!(plan["items"][0]["uri"], "tidal:track:999101", "{plan}");

    let hub = crate::discover::hub_versions(&s, &uri).await;
    assert!(
        hub.iter().any(|v| v.source == "tidal"),
        "claim-free card for known ISRC must keep TIDAL link in hub_versions: {hub:?}"
    );
}

#[tokio::test]
async fn album_with_two_recordings_and_artist_cards_keep_links() {
    const R1: &str = "11111111-1111-4111-8111-910000000001";
    const R2: &str = "22222222-2222-4222-8222-910000000002";

    let mock = Router::new()
        .route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({"items": [], "cursor": null, "reach_truncated": false}))
            }),
        )
        .route(
            "/v1/resources/by-uri",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                let uri = q["uri"].as_str();
                if uri == "https://open.spotify.com/album/1111111111111111alb999" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-album-two-recs",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicAlbum",
                            "name": "Two Track Album",
                            "site": "Spotify",
                            "recordings": [R1, R2],
                            "also_on": [{"uri": "https://tidal.com/album/999201", "site": "TIDAL"}]
                        })),
                    );
                }
                if uri == "https://open.spotify.com/artist/1111111111111111art999" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-artist-two-recs",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicGroup",
                            "name": "Artist With Recordings",
                            "site": "Spotify",
                            "recordings": [R1, R2],
                            "also_on": [
                                {"uri": format!("https://musicbrainz.org/recording/{R1}"), "site": "MusicBrainz"},
                                {"uri": "https://tidal.com/artist/999202", "site": "TIDAL"}
                            ]
                        })),
                    );
                }
                if uri == "https://open.spotify.com/playlist/1111111111111111pls999" {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "c-playlist-two-recs",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicPlaylist",
                            "name": "Playlist With Recordings",
                            "site": "Spotify",
                            "recordings": [R1, R2],
                            "also_on": [{"uri": "https://tidal.com/playlist/999203", "site": "TIDAL"}]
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

    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = two_people_node(dir.path(), &base).await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();

    let app = router(s.clone());
    for (item_path, uri, label) in [
        (
            Some("/v1/item/album/spotify-1111111111111111alb999"),
            "https://open.spotify.com/album/1111111111111111alb999",
            "album card with two recordings",
        ),
        (
            Some("/v1/item/artist/spotify-1111111111111111art999"),
            "https://open.spotify.com/artist/1111111111111111art999",
            "artist card with recording relations",
        ),
        (
            None,
            "https://open.spotify.com/playlist/1111111111111111pls999",
            "playlist card with multiple recordings",
        ),
    ] {
        let (st, item, _) = send_as(
            &app,
            "GET",
            &format!("/v1/discover/item?uri={uri}"),
            Some("s3cret"),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label}: {item}");
        assert!(
            item["item"]["also_on"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["source"] == "tidal"),
            "{label} must keep TIDAL link on discover/item: {item}"
        );

        if let Some(path) = item_path {
            let (st, pg, _) = send_as(&app, "GET", path, Some("s3cret"), &[], None).await;
            assert_eq!(st, StatusCode::OK, "{label}: {pg}");
            assert!(
                sources(&pg).contains(&("tidal".into(), false)),
                "{label} must keep TIDAL link on item page: {pg}"
            );
        }
    }
}
