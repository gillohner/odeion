//! One page per artist and album (`one_page`): the library, TIDAL and Qobuz put together by ids,
//! with stand-ins for Pinakes, MusicBrainz, TIDAL and Qobuz.

use super::*;
use serde_json::{json, Value};
use std::collections::HashMap;

const QUEEN: &str = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
const OPERA: &str = "6b47c9a0-b9e1-3df9-a5e8-50a6ce0dbdbd";
const QOBUZ_QUEEN: &str = "https://open.qobuz.com/artist/43821";

type Asked = Arc<std::sync::Mutex<Vec<String>>>;

/// TIDAL's albums: id, title, type, date, barcode.
const TIDAL_ALBUMS: [(&str, &str, &str, &str, &str); 5] = [
    ("51", "Innuendo", "ALBUM", "1991-02-05", "0602527717001"),
    ("52", "Innuendo", "SINGLE", "1991-01-14", "0602527717002"),
    ("53", "Jazz", "ALBUM", "1978-11-10", "0602527717003"),
    (
        "55",
        "A Night at the Opera",
        "ALBUM",
        "1975-11-21",
        "0602527717005",
    ),
    (
        "56",
        "A Night at the Opera (Deluxe Edition)",
        "ALBUM",
        "2011-03-14",
        "0602527717006",
    ),
];

fn tidal_album(id: &str) -> Option<Value> {
    let (id, title, kind, date, code) = TIDAL_ALBUMS.into_iter().find(|a| a.0 == id)?;
    Some(json!({"id": id, "type": "albums",
        "attributes": {"title": title, "albumType": kind, "releaseDate": date, "barcodeId": code,
            "mediaTags": ["LOSSLESS"], "numberOfItems": 1},
        "relationships": {
            "artists": {"data": [{"id": "8992", "type": "artists"}]},
            "items": {"data": [{"id": format!("{id}1"), "type": "tracks", "meta": {"trackNumber": 1, "volumeNumber": 1}}]}}}))
}

fn tidal_track(id: &str, title: &str) -> Value {
    json!({"id": id, "type": "tracks", "attributes": {"title": title, "duration": "PT3M20S"},
        "relationships": {"artists": {"data": [{"id": "8992", "type": "artists"}]}}})
}

fn qobuz_album(id: &str) -> Value {
    let (title, date, upc) = match id {
        "q53" => ("Jazz", "1978-11-10", "602527717003"),
        "q55" => ("A Night at the Opera", "1975-11-21", "0602527717005"),
        _ => ("The Miracle", "1989-05-22", "0602527717009"),
    };
    json!({"id": id, "title": title, "artist": {"id": 43821, "name": "Queen"}, "upc": upc,
        "release_date_original": date, "product_type": "album",
        "maximum_bit_depth": 24, "maximum_sampling_rate": 96,
        "tracks": {"items": [{"id": 701, "title": "Death on Two Legs", "track_number": 1, "duration": 223,
            "performer": {"name": "Queen"}}]}})
}

/// Every service this needs on one port; what was asked is written down.
async fn services() -> (String, Asked) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let asked: Asked = Default::default();
    let a = asked.clone();
    let mock = Router::new().fallback(move |uri: axum::http::Uri| {
        let asked = a.clone();
        async move {
            let q: Vec<(String, String)> =
                url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
                    .into_owned()
                    .collect();
            let one = |k: &str| {
                q.iter()
                    .find(|(x, _)| x == k)
                    .map(|(_, v)| v.clone())
                    .unwrap_or_default()
            };
            asked
                .lock()
                .unwrap()
                .push(format!("{} {}", uri.path(), one("uri") + &one("query")));
            let artists = json!([{"id": "8992", "type": "artists", "attributes": {"name": "Queen"}}]);
            let answer = match uri.path() {
                "/oauth2/token" | "/v1/oauth2/token" => {
                    json!({"access_token": "app-token", "refresh_token": "r", "expires_in": 14400})
                }
                "/v1/resources/by-uri" => match one("uri").as_str() {
                    u if u == format!("https://musicbrainz.org/artist/{QUEEN}") => {
                        json!({"id": "a1", "uri": u, "status": "ok", "type": "MusicGroup", "name": "Queen",
                            "site": "MusicBrainz", "details": {"facts": {"mbid": QUEEN}}, "also_on": [
                            {"uri": "https://tidal.com/artist/8992", "site": "TIDAL", "derived": true},
                            {"uri": "https://tidal.com/artist/999", "site": "TIDAL", "maybe": true},
                            {"uri": QOBUZ_QUEEN, "site": "Qobuz", "derived": true}]})
                    }
                    // As on Pinakes today: the services' own cards name each other, no MusicBrainz id
                    u if u.ends_with("tidal.com/artist/8992") => {
                        json!({"id": "a2", "uri": u, "status": "ok", "type": "MusicGroup", "name": "Queen", "site": "TIDAL",
                            "also_on": [{"uri": QOBUZ_QUEEN, "site": "Qobuz"}]})
                    }
                    QOBUZ_QUEEN => {
                        json!({"id": "a3", "uri": QOBUZ_QUEEN, "status": "ok", "type": "MusicGroup", "name": "Queen", "site": "Qobuz",
                            "also_on": [{"uri": "https://tidal.com/artist/8992", "site": "TIDAL"}]})
                    }
                    _ => return StatusCode::NOT_FOUND.into_response(),
                },
                "/ws/2/release" => {
                    let code = |c: &str| one("query").contains(c);
                    let group = if code("602527717005") || code("602527717006") {
                        OPERA
                    } else if code("602527717001") {
                        "1a4c4d5e-0000-4000-8000-000000000001"
                    } else {
                        return Json(json!({"releases": []})).into_response();
                    };
                    let printed = one("query").rsplit(':').next().unwrap_or_default().to_string();
                    json!({"releases": [{"barcode": printed, "release-group": {"id": group}}]})
                }
                "/artists" => {
                    let id = one("filter[id]");
                    json!({"data": [{"id": id, "type": "artists", "attributes": {"name": "Queen"}}]})
                }
                "/artists/8992/relationships/albums" => {
                    let ids: Vec<Value> = TIDAL_ALBUMS
                        .iter()
                        .map(|a| json!({"id": a.0, "type": "albums"}))
                        .collect();
                    json!({"data": ids, "links": {}})
                }
                "/artists/777/relationships/albums" => json!({"data": [], "links": {}}),
                "/artists/8992/relationships/tracks" => {
                    json!({"data": [{"id": "901", "type": "tracks"}, {"id": "902", "type": "tracks"}], "links": {}})
                }
                "/tracks" => json!({"data": [
                    tidal_track("901", "Death on Two Legs (Remastered 2011)"),
                    tidal_track("902", "Bohemian Rhapsody")], "included": artists}),
                "/albums" => {
                    let data: Vec<Value> = q
                        .iter()
                        .filter(|(k, _)| k == "filter[id]")
                        .filter_map(|(_, v)| tidal_album(v))
                        .collect();
                    json!({"data": data, "included": artists})
                }
                p if p.starts_with("/albums/") => {
                    let id = p.trim_start_matches("/albums/");
                    let Some(album) = tidal_album(id) else {
                        return StatusCode::NOT_FOUND.into_response();
                    };
                    let song = tidal_track(&format!("{id}1"), "Death on Two Legs");
                    json!({"data": album, "included": [artists[0], song]})
                }
                "/artist/get" => json!({"id": 43821, "name": "Queen", "albums": {"total": 3, "items":
                    [qobuz_album("q53"), qobuz_album("q55"), qobuz_album("q59")]}}),
                "/artist/page" => json!({"id": 43821, "top_tracks": []}),
                "/album/get" => qobuz_album(&one("album_id")),
                _ => return StatusCode::NOT_FOUND.into_response(),
            };
            Json(answer).into_response()
        }
    });
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    (base, asked)
}

/// A node with Queen in its library, signed in to TIDAL and Qobuz.
async fn node(dir: &std::path::Path, base: &str) -> (Arc<NodeState>, i64, HashMap<String, i64>) {
    node_with(dir, base, true).await
}

async fn node_with(
    dir: &std::path::Path,
    base: &str,
    has_queen: bool,
) -> (Arc<NodeState>, i64, HashMap<String, i64>) {
    let s = state_with(
        dir,
        None,
        pm_pubky::config::PmPubkyConfig {
            pinakes_base: base.to_string(),
            nexus_base: format!("{base}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        },
    )
    .await;
    s.set_contact("test@example.org").unwrap();
    crate::qobuz::set_api_base(base);
    {
        let mut bases = s.info_bases.write().unwrap();
        let b = &mut *bases;
        b.musicbrainz = base.to_string();
        for other in [
            &mut b.wikidata,
            &mut b.wikipedia,
            &mut b.commons,
            &mut b.fanart,
            &mut b.audiodb,
        ] {
            *other = "http://127.0.0.1:9".into();
        }
    }
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.to_string();
        ep.auth_base = base.to_string();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    let mut albums = HashMap::new();
    let mut artist = 0;
    {
        let lib = s.library.lock().unwrap();
        let session = json!({"access_token": "owner-token", "refresh_token": "r", "user_id": "1", "scope": "playback",
            "expires_at": pm_library::db::now_unix() + 3600});
        lib.set_setting("tidal.user", &session.to_string()).unwrap();
        lib.set_setting(
            crate::qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(
            crate::qobuz::STATE_KEY,
            r#"{"enabled": true, "quality": "max", "session": {"token": "tok-1", "hires": true}}"#,
        )
        .unwrap();
        // (a whole album: with a song or two of it, the single of that name could be meant too)
        let innuendo = [
            "Headlong",
            "Innuendo",
            "Delilah",
            "Don't Try So Hard",
            "Ride the Wild Wind",
            "Bijou",
            "The Hitman",
        ];
        let songs = innuendo
            .iter()
            .map(|song| ("Innuendo", *song, 1991))
            .chain([("A Night at the Opera", "Death on Two Legs", 1975)])
            .filter(|_| has_queen);
        for (k, (title, song, year)) in songs.enumerate() {
            let mut t = untagged_track(dir.join(format!("{k}.flac")), song, "Queen");
            t.track_no = Some(k as u32 + 1);
            t.artists[0].mbid = pm_model::Mbid::parse(QUEEN).ok();
            t.album = Some(pm_model::Album {
                id: None,
                title: title.into(),
                album_artist: Some("Queen".into()),
                release_mbid: None,
                release_group_mbid: (year == 1975).then(|| pm_model::Mbid::parse(OPERA).unwrap()),
                year: Some(year),
                upc: None,
                total_discs: None,
            });
            let id = lib.upsert_track(&t).unwrap();
            let t = lib.get_track(id).unwrap().unwrap();
            artist = t.artists[0].id.unwrap();
            albums.insert(title.to_string(), t.album.unwrap().id.unwrap());
        }
    }
    (s, artist, albums)
}

/// The page once nothing about it is on its way any more.
async fn whole(app: &Router, path: &str) -> Value {
    for _ in 0..200 {
        let (st, pg) = call(app, "GET", path, None).await;
        assert_eq!(st, StatusCode::OK, "{path}: {pg}");
        if pg["pending"] != true && pg["about_pending"] != true && pg["reading"] != true {
            return pg;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!("{path} never settled");
}

fn all<'a>(v: &'a Value, list: &str, field: &str) -> Vec<&'a str> {
    v[list]
        .as_array()
        .map(|a| a.iter().map(|x| x[field].as_str().unwrap_or("-")).collect())
        .unwrap_or_default()
}

/// Queen from the library, TIDAL's link, Qobuz's link or MusicBrainz's id is one page: his albums
/// first, then what TIDAL and Qobuz have beyond them, each once; the top songs once each.
#[tokio::test]
async fn an_artist_is_one_page_whichever_source_opens_it() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let (base, _) = services().await;
    let dir = tempfile::tempdir().unwrap();
    let (s, artist, albums) = node(dir.path(), &base).await;
    let app = router(s.clone());
    let lib = format!("lib-{artist}");
    let qobuz = discover::page_id(QOBUZ_QUEEN);
    let ids = [
        "tidal-8992".to_string(),
        lib.clone(),
        qobuz.clone(),
        format!("mb-{QUEEN}"),
    ];
    for id in &ids {
        let pg = whole(&app, &format!("/v1/item/artist/{id}")).await;
        assert_eq!(pg["id"], lib, "{id}: {pg}");
        assert_eq!(pg["title"], "Queen", "{id}");
        assert_eq!(pg["target"]["artist_id"], artist, "{id}: tags stay on his artist");
        assert_eq!(
            pg.get("opened_as").and_then(Value::as_str),
            (*id != lib).then_some(id.as_str()),
            "{id}"
        );
        assert_eq!(
            all(&pg, "albums", "id"),
            [
                format!("lib-{}", albums["Innuendo"]).as_str(),
                format!("lib-{}", albums["A Night at the Opera"]).as_str(),
                "tidal-56",
                "tidal-52",
                discover::page_id("https://open.qobuz.com/album/q59").as_str(),
                "tidal-53",
            ],
            "{id}: {}",
            pg["albums"]
        );
        let songs = all(&pg, "songs", "title");
        assert_eq!(songs.len(), 9, "{id}: his eight and one more: {songs:?}");
        assert_eq!(songs[8], "Bohemian Rhapsody", "{id}: his come first");
        assert_eq!(
            songs
                .iter()
                .filter(|t| t.starts_with("Death on Two Legs"))
                .count(),
            1,
            "{id}: {songs:?}"
        );
        assert_eq!(pg["plays_from"]["service"], "library", "{id}");
        assert_eq!(
            all(&pg, "joined", "source"),
            ["library", "tidal", "qobuz"],
            "{id}"
        );
        assert_eq!(
            all(&pg, "joined", "page"),
            [lib.as_str(), "tidal-8992", qobuz.as_str()],
            "{id}"
        );
        assert!(
            all(&pg, "also_on", "source").is_empty(),
            "{id}: {}",
            pg["also_on"]
        );
    }
}

/// An artist the library doesn't have, on TIDAL and Qobuz: one page too, by the link Pinakes keeps
/// between the two.
#[tokio::test]
async fn an_artist_two_services_have_is_one_page_without_a_library_copy() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let (base, _) = services().await;
    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = node_with(dir.path(), &base, false).await;
    let app = router(s);
    for id in ["tidal-8992".to_string(), discover::page_id(QOBUZ_QUEEN)] {
        let pg = whole(&app, &format!("/v1/item/artist/{id}")).await;
        assert_eq!(pg["id"], "tidal-8992", "{pg}");
        assert_eq!(all(&pg, "joined", "source"), ["tidal", "qobuz"], "{pg}");
        let albums = all(&pg, "albums", "title");
        assert_eq!(albums.iter().filter(|t| **t == "Jazz").count(), 1, "{albums:?}");
        assert!(albums.contains(&"The Miracle"), "Qobuz's own: {albums:?}");
    }
}

/// The name alone joins nothing: another Queen on TIDAL keeps a page of its own, and so does the
/// link Pinakes is not sure of.
#[tokio::test]
async fn an_artist_of_the_same_name_stays_apart() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let (base, _) = services().await;
    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = node(dir.path(), &base).await;
    let app = router(s);
    for id in ["tidal-777", "tidal-999"] {
        let pg = whole(&app, &format!("/v1/item/artist/{id}")).await;
        assert_eq!(pg["title"], "Queen", "{pg}");
        assert_eq!(pg["id"], id, "{pg}");
        assert!(
            pg["target"]["uri"].as_str().unwrap().contains("tidal.com"),
            "{pg}"
        );
        assert!(all(&pg, "joined", "source").is_empty(), "{pg}");
        assert!(all(&pg, "albums", "id").is_empty(), "{pg}");
    }
}

/// An album the library has, matched only by its release group, is one page with TIDAL's and
/// Qobuz's; the deluxe edition of the same group is another release.
#[tokio::test]
async fn an_album_is_one_page_and_its_deluxe_edition_another() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let (base, asked) = services().await;
    let dir = tempfile::tempdir().unwrap();
    let (s, _, albums) = node(dir.path(), &base).await;
    let app = router(s.clone());
    let lib = format!("lib-{}", albums["A Night at the Opera"]);
    let qobuz = discover::page_id("https://open.qobuz.com/album/q55");
    for id in ["tidal-55", qobuz.as_str(), lib.as_str(), &format!("mb-{OPERA}")] {
        let pg = whole(&app, &format!("/v1/item/album/{id}")).await;
        assert_eq!(pg["id"], lib, "{id}: {pg}");
        assert_eq!(pg["target"]["album_id"], albums["A Night at the Opera"], "{id}");
        assert_eq!(
            all(&pg, "joined", "source"),
            ["library", "tidal", "qobuz"],
            "{id}: {pg}"
        );
        assert_eq!(
            all(&pg, "joined", "label")[1..],
            ["TIDAL · FLAC 16/44.1", "Qobuz · FLAC 24/96"],
            "{id}"
        );
        assert_eq!(pg["songs"].as_array().unwrap().len(), 1, "{id}: songs once");
        assert!(pg["songs"][0]["track_id"].is_i64(), "{id}: his copy first");
        assert_eq!(pg["plays_from"]["service"], "library", "{id}");
    }
    // Another of its sources, for this time
    let pg = whole(&app, &format!("/v1/item/album/{lib}?from=qobuz")).await;
    assert_eq!(pg["id"], lib);
    assert_eq!(pg["songs"][0]["uri"], "qobuz:track:701", "{pg}");
    assert_eq!(pg["plays_from"]["service"], "qobuz", "{pg}");
    // TIDAL before the library in the play order: its songs, on the same page
    s.library
        .lock()
        .unwrap()
        .set_setting("me.prefs", r#"{"play_order": ["tidal", "library", "qobuz"]}"#)
        .unwrap();
    let pg = whole(&app, &format!("/v1/item/album/{lib}")).await;
    assert_eq!(pg["id"], lib);
    assert_eq!(pg["songs"][0]["uri"], "tidal:track:551", "{pg}");
    assert_eq!(pg["plays_from"]["service"], "tidal", "{pg}");

    let pg = whole(&app, "/v1/item/album/tidal-56").await;
    assert_eq!(pg["id"], "tidal-56", "{pg}");
    assert!(all(&pg, "joined", "source").is_empty(), "{pg}");
    assert_eq!(pg["artist"]["id"], "tidal-8992", "its artist opens a page: {pg}");
    // A barcode's release group is asked once, then kept
    let groups = asked
        .lock()
        .unwrap()
        .iter()
        .filter(|a| a.starts_with("/ws/2/release ") && a.contains("602527717005"))
        .count();
    assert_eq!(groups, 1);
}

/// Pinakes and MusicBrainz not answering: every page is there as before, each on its own.
#[tokio::test]
async fn without_an_answer_the_pages_stay_as_they_were() {
    let _api_guard = crate::qobuz::API_TEST_LOCK.lock().await;
    let (base, _) = services().await;
    let dir = tempfile::tempdir().unwrap();
    let (s, artist, _) = node(dir.path(), &base).await;
    s.set_pinakes_base("http://127.0.0.1:9").unwrap();
    s.info_bases.write().unwrap().musicbrainz = "http://127.0.0.1:9".into();
    let app = router(s);
    let pg = whole(&app, &format!("/v1/item/artist/lib-{artist}")).await;
    assert_eq!(pg["id"], format!("lib-{artist}"));
    assert_eq!(pg["albums"].as_array().unwrap().len(), 2, "{pg}");
    assert!(all(&pg, "joined", "source").is_empty(), "{pg}");
    let pg = whole(&app, "/v1/item/artist/tidal-8992").await;
    assert_eq!(pg["id"], "tidal-8992", "{pg}");
    assert_eq!(pg["albums"].as_array().unwrap().len(), 5, "{pg}");
}
