//! End-to-end integration tests for Phase 5 phone-mode social routes: tags, collections,
//! collections from tags (`smart`), Follow, and minimal `PHONE_CAPABILITIES`.

use reqwest::Method;
use serde_json::{json, Value};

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

#[tokio::test]
async fn phone_mode_supports_tags_collections_smart_and_follow() {
    let dir = tempfile::tempdir().unwrap();
    let phone = pm_offline::phone::Phone::open(pm_offline::phone::Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: Some("o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy".into()),
        tidal: Default::default(),
    })
    .unwrap();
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
    assert!(search_t["others"]
        .as_array()
        .unwrap()
        .iter()
        .all(|v| v.is_string()));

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

    // 3. Collections: create (with validation), visibility, play-from, from-queue, shared/resolve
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

    let (st, fq) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/playlists/from-queue",
        Some(json!({ "name": "From queue", "uris": [tidal, "not-a-valid-uri"] })),
    )
    .await;
    assert_eq!(st, 200, "{fq}");
    assert_eq!(fq["skipped"], json!(["not-a-valid-uri"]));

    let (st, resolved) = call(
        &http,
        &base,
        &key,
        Method::GET,
        "/v1/shared/resolve?link=pubky://pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy/pub/social/v1/posts/0035WKVKQDHSM",
        None,
    )
    .await;
    assert_eq!(st, 200, "{resolved}");
    assert_eq!(resolved["id"], "0035WKVKQDHSM");

    // 4. Smart collections from tags: validation + create + tracks
    let (st, bad_smart) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "Bad Net", "reach": "all", "tags": ["a", "b", "c", "d"], "match": "all" })),
    )
    .await;
    assert_eq!(st, 400, "{bad_smart}");

    let (st, smart_created) = call(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/smart",
        Some(json!({ "name": "#ambient mix", "reach": "me", "tags": ["ambient"], "match": "any" })),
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
    assert_eq!(sm_tracks["matched"], 1);
    assert_eq!(sm_tracks["items"][0]["uri"], "https://tidal.com/track/12345");

    // 5. Follow validation + pending Follow write
    let (st, bad_fol) = call(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/profiles/not-a-valid-pubky-key/follow",
        None,
    )
    .await;
    assert_eq!(st, 400, "{bad_fol}");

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
