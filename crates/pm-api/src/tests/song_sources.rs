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
