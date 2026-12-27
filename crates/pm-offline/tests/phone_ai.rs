//! PR 1 integration tests for `/v1/ai/*` in phone mode:
//! capability advertisement, off by default, local FileStore (`sign-ins.json` mode 0600),
//! key isolation on URL change, both OpenAI-compatible and Anthropic servers, and Stop/cut-off.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use pm_offline::phone::{Config, Phone};
use reqwest::Method;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const PUBKY: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";
const MBID_PHONE: &str = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    OkOpenAi,
    OkAnthropic,
    CutOff,
    WaitStop,
}

struct FakeAi {
    mode: Mutex<Mode>,
    calls: AtomicUsize,
    started: Arc<Notify>,
    release: Arc<Notify>,
}

impl Default for FakeAi {
    fn default() -> Self {
        Self {
            mode: Mutex::new(Mode::OkOpenAi),
            calls: AtomicUsize::new(0),
            started: Arc::new(Notify::new()),
            release: Arc::new(Notify::new()),
        }
    }
}

async fn handle_openai(State(st): State<Arc<FakeAi>>, Json(body): Json<Value>) -> Response {
    let step = st.calls.fetch_add(1, Ordering::SeqCst);
    let mode = *st.mode.lock().unwrap();
    let is_tag_req = body["messages"].as_array().is_some_and(|msgs| {
        msgs.iter()
            .filter_map(|m| m["content"].as_str())
            .any(|c| c.contains("\"targets\":"))
    });
    let is_review_req = body["messages"].as_array().is_some_and(|msgs| {
        msgs.iter()
            .filter_map(|m| m["content"].as_str())
            .any(|c| c.contains("\"untagged_samples\":"))
    });
    match mode {
        Mode::CutOff => Json(json!({
            "choices": [{ "message": { "content": "{\"action\": \"pick\"" } }]
        }))
        .into_response(),
        Mode::WaitStop => {
            st.started.notify_one();
            st.release.notified().await;
            Json(json!({
                "choices": [{ "message": { "content": r#"{"action":"pick","picks":[],"reply":"late"}"# } }]
            }))
            .into_response()
        }
        Mode::OkOpenAi | Mode::OkAnthropic => {
            if is_review_req {
                let content = json!({
                    "reply": "Reviewed your phone library summary.",
                    "collections": [{
                        "title": "Phone #jungle",
                        "rules": { "tags": ["jungle"], "match": "any", "limit": 25 }
                    }],
                    "tag_groups": [{
                        "title": "Phone picks",
                        "items": [{ "id": "t1", "tags": ["dub", "drum-and-bass"] }]
                    }],
                    "missing_music": [{ "kind": "album", "query": "Mono", "artist": "Phone Artist" }]
                })
                .to_string();
                return Json(json!({ "choices": [{ "message": { "content": content } }] })).into_response();
            }
            if is_tag_req {
                let content = json!({
                    "reply": "Phone tag proposals.",
                    "items": [{
                        "id": "t1",
                        "tags": ["drum-and-bass", "jungle", "deep-house", "<script>bad</script>"]
                    }]
                })
                .to_string();
                return Json(json!({ "choices": [{ "message": { "content": content } }] })).into_response();
            }
            if step == 0 {
                return Json(json!({
                    "choices": [{ "message": { "content": r#"{"action":"search","queries":[{"query":"Mono","source":"library"}]}"# } }]
                }))
                .into_response();
            }
            let content = json!({
                "action": "pick",
                "reply": "Late-night phone queue",
                "title_suggestion": "Phone Dub",
                "picks": [
                    { "id": "c1" },
                    { "id": "c999", "title": "Not Real", "artist": "Nobody" }
                ]
            })
            .to_string();
            Json(json!({ "choices": [{ "message": { "content": content } }] })).into_response()
        }
    }
}

async fn handle_anthropic(State(st): State<Arc<FakeAi>>, headers: HeaderMap) -> Response {
    let key = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if key != "sk-phone-ant" {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let step = st.calls.fetch_add(1, Ordering::SeqCst);
    let content = if step == 0 {
        r#"{"action":"search","queries":[{"query":"Mono","source":"library"}]}"#.to_string()
    } else {
        json!({
            "action": "pick",
            "reply": "Anthropic phone queue",
            "title_suggestion": "Phone Claude",
            "picks": [{ "id": "c1" }]
        })
        .to_string()
    };
    Json(json!({ "content": [{ "type": "text", "text": content }] })).into_response()
}

async fn spawn_fake_ai() -> (Arc<FakeAi>, String, tokio::task::JoinHandle<()>) {
    let st = Arc::new(FakeAi::default());
    let app = Router::new()
        .route("/v1/models", get(|| async { Json(json!({ "data": [] })) }))
        .route("/v1/chat/completions", post(handle_openai))
        .route("/v1/messages", post(handle_anthropic))
        .with_state(st.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (st, format!("http://{addr}/v1"), task)
}

fn tagged_flac(comments: &[&str]) -> Vec<u8> {
    let src = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let mut body = Vec::new();
    let vendor = b"phone ai test";
    body.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    body.extend_from_slice(vendor);
    body.extend_from_slice(&(comments.len() as u32).to_le_bytes());
    for c in comments {
        body.extend_from_slice(&(c.len() as u32).to_le_bytes());
        body.extend_from_slice(c.as_bytes());
    }
    let mut out = src[..4].to_vec();
    let mut i = 4;
    loop {
        let h = src[i];
        let last = h & 0x80 != 0;
        let len = u32::from_be_bytes([0, src[i + 1], src[i + 2], src[i + 3]]) as usize;
        if h & 0x7f == 4 {
            out.push((if last { 0x80 } else { 0 }) | 4);
            out.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
            out.extend_from_slice(&body);
        } else {
            out.extend_from_slice(&src[i..i + 4 + len]);
        }
        i += 4 + len;
        if last {
            break;
        }
    }
    out.extend_from_slice(&src[i..]);
    out
}

async fn call_json(
    http: &reqwest::Client,
    base: &str,
    key: &str,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = http.request(method, format!("{base}{uri}")).bearer_auth(key);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.unwrap();
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap();
    let v = resp.json().await.unwrap_or_else(|_| json!({}));
    (status, v)
}

#[tokio::test]
async fn phone_ai_stays_local_works_with_both_formats_and_stops() {
    let (ai_state, ai_url, _ai_task) = spawn_fake_ai().await;
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: Some(PUBKY.into()),
        tidal: Default::default(),
    })
    .unwrap();
    let key = phone.key().to_string();
    let (addr, _srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    // 1. Advertises capability, off by default
    let (st, info) = call_json(&http, &base, &key, Method::GET, "/v1/info", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(info["capabilities"].as_array().unwrap().contains(&json!("ai")));

    let (st, status) = call_json(&http, &base, &key, Method::GET, "/v1/ai/status", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status["enabled"], false);
    assert_eq!(status["configured"], false);

    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/ask",
        Some(json!({ "prompt": "mono" })),
    )
    .await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);

    // Upload a song and tag it on the phone
    let flac = tagged_flac(&[
        "TITLE=Mono Dub",
        "ARTIST=Phone Artist",
        &format!("MUSICBRAINZ_TRACKID={MBID_PHONE}"),
    ]);
    let (st, up) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/library/uploads",
        Some(json!({ "name": "mono.flac", "size": flac.len() })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let uid = up["id"].as_str().unwrap().to_string();
    let put_resp = http
        .put(format!("{base}/v1/library/uploads/{uid}?offset=0"))
        .bearer_auth(&key)
        .body(flac)
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status().as_u16(), 200);
    let done: Value = put_resp.json().await.unwrap();
    assert_eq!(done["state"], "stored", "upload result: {done}");
    let songs_now = phone.songs().list();
    assert_eq!(songs_now.len(), 1, "uploaded song list: {songs_now:?}");

    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({
            "uri": format!("https://musicbrainz.org/recording/{MBID_PHONE}"),
            "label": "dub"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 2. Configure OpenAI-compatible locally on phone; secret stays in FileStore (sign-ins.json 0600), not GET response
    let (st, saved) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/ai/settings",
        Some(json!({
            "enabled": true,
            "provider": "openai_compatible",
            "base_url": ai_url,
            "model": "llama3.2",
            "api_key": "sk-phone-secret"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{saved}");
    assert_eq!(saved["has_key"], true);
    assert!(!saved.to_string().contains("sk-phone-secret"));

    let sign_ins = dir.path().join("sign-ins.json");
    assert!(sign_ins.exists(), "key stored in FileStore sign-ins.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&sign_ins).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    let (st, tr) = call_json(&http, &base, &key, Method::POST, "/v1/ai/test", Some(json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tr["ok"], true);

    // Test with changed URL must not leak old saved key
    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/test",
        Some(json!({ "base_url": "http://127.0.0.1:9/v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 3. Ask works and drops unresolvable picks
    ai_state.calls.store(0, Ordering::SeqCst);
    let (st, ask) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/ask",
        Some(json!({ "prompt": "mono dub" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ask}");
    assert_eq!(ask["picks"].as_array().unwrap().len(), 1);
    assert_eq!(ask["dropped_count"], 1);
    assert!(ask["picks"][0]["reason"].as_str().unwrap().contains("dub"));

    // 4. Cut-off JSON & Stop
    *ai_state.mode.lock().unwrap() = Mode::CutOff;
    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/ask",
        Some(json!({ "prompt": "mono" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);

    *ai_state.mode.lock().unwrap() = Mode::WaitStop;
    ai_state.calls.store(0, Ordering::SeqCst);
    let http_c = http.clone();
    let base_c = base.clone();
    let key_c = key.clone();
    let task = tokio::spawn(async move {
        call_json(
            &http_c,
            &base_c,
            &key_c,
            Method::POST,
            "/v1/ai/ask",
            Some(json!({ "prompt": "wait" })),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), ai_state.started.notified())
        .await
        .expect("phone fake AI WaitStop started");
    let (st_busy, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/ask",
        Some(json!({ "prompt": "concurrent" })),
    )
    .await;
    assert_eq!(st_busy, StatusCode::CONFLICT);
    let (st_stop, stop_v) = call_json(&http, &base, &key, Method::POST, "/v1/ai/stop", None).await;
    assert_eq!(st_stop, StatusCode::OK);
    assert_eq!(stop_v["stopped"], true);
    let (st_ask, _) = task.await.unwrap();
    assert_eq!(st_ask, StatusCode::REQUEST_TIMEOUT);
    ai_state.release.notify_one();

    // 5. Switch to Anthropic without re-entering key is refused (400), then succeeds with new key
    let (st, refused) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/ai/settings",
        Some(json!({ "provider": "anthropic", "base_url": format!("{ai_url}/") })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "must require re-entering key: {refused}"
    );

    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/ai/settings",
        Some(json!({
            "provider": "anthropic",
            "base_url": ai_url,
            "model": "claude-phone",
            "api_key": "sk-phone-ant"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    *ai_state.mode.lock().unwrap() = Mode::OkAnthropic;
    ai_state.calls.store(0, Ordering::SeqCst);
    phone.set_ai_timeout_for_test(Duration::from_secs(5));
    let (st, ant) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/ask",
        Some(json!({ "prompt": "mono" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ant}");
    assert_eq!(ant["picks"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn phone_ai_tag_proposals_apply_and_undo() {
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: Some(PUBKY.into()),
        tidal: Default::default(),
    })
    .unwrap();
    let key = phone.key().to_string();
    let (addr, _srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let (ai_state, ai_url, _ai_srv) = spawn_fake_ai().await;
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    // Upload a song with a MusicBrainz id so the phone can tag it
    let uri = format!("https://musicbrainz.org/recording/{MBID_PHONE}");
    let uri_vocab = "https://musicbrainz.org/recording/00000000-0000-0000-0000-000000000203";
    let flac = tagged_flac(&[
        "TITLE=Stepper",
        "ARTIST=Mala",
        &format!("MUSICBRAINZ_TRACKID={MBID_PHONE}"),
    ]);
    let (st, up) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/library/uploads",
        Some(json!({ "name": "stepper.flac", "size": flac.len() })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let uid = up["id"].as_str().unwrap().to_string();
    let put_resp = http
        .put(format!("{base}/v1/library/uploads/{uid}?offset=0"))
        .bearer_auth(&key)
        .body(flac)
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status().as_u16(), 200);
    let track_id = phone.songs().list()[0].id;

    // Configure OpenAI-compatible AI
    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/ai/settings",
        Some(json!({
            "enabled": true,
            "provider": "openai_compatible",
            "base_url": ai_url,
            "model": "phone-tagger"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Pre-seed phone tags: #dnb on another song (so AI knows user's spelling) and #jungle on uri
    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": uri_vocab, "label": "dnb" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": uri, "label": "jungle" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    *ai_state.mode.lock().unwrap() = Mode::OkOpenAi;
    let (st, prop) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/tag-proposals",
        Some(json!({ "items": [{ "track_id": track_id }] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "phone proposals: {prop}");
    let proposed: Vec<&str> = prop["items"][0]["proposed"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["label"].as_str().unwrap())
        .collect();
    assert_eq!(proposed, vec!["dnb", "deep-house"]);

    // Verify nothing was added before apply
    let (st, before) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/tags?track_id={track_id}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(before["tags"].as_array().unwrap().len(), 1);

    // Apply approved pairs (including pre-existing #jungle to confirm skipped_existing & safe Undo)
    let (st, applied) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/tags/apply",
        Some(json!({
            "pairs": [
                { "track_id": track_id, "label": "jungle" },
                { "track_id": track_id, "label": "dnb" }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "phone apply: {applied}");
    assert_eq!(applied["skipped_existing"], 1);
    let added = applied["added"].as_array().unwrap();
    assert_eq!(added.len(), 1);
    assert_eq!(added[0]["label"], "dnb");

    // Undo removes ONLY newly added #dnb, keeping pre-existing #jungle
    let (st, undone) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/tags/undo",
        Some(json!({ "pairs": added })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "phone undo: {undone}");
    assert_eq!(undone["removed"], 1);

    // Empty-target pair in Undo MUST be rejected (never triggers account-wide delete)
    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/tags/undo",
        Some(json!({ "pairs": [{ "label": "jungle" }] })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Mid-batch write failure on second pair rolls back the first pair cleanly
    let bad_post_uri = format!("pubky://{PUBKY}/pub/social/v1/posts/0035WKVKQDHSM");
    let (st, rb_err) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/tags/apply",
        Some(json!({
            "pairs": [
                { "track_id": track_id, "label": "should-rollback" },
                { "uri": bad_post_uri, "label": "private-fail" }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "phone mid-batch fail: {rb_err}");
    assert!(
        rb_err["error"]
            .as_str()
            .unwrap_or("")
            .contains("public before tagging it"),
        "expected put() post-guard refusal after pair 1 wrote: {rb_err}"
    );

    let (st, after_undo) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        &format!("/v1/tags?track_id={track_id}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let final_labels: Vec<&str> = after_undo["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["label"].as_str().unwrap())
        .collect();
    assert!(!final_labels.contains(&"should-rollback"));
    assert_eq!(final_labels, vec!["jungle"]);

    // 7. Phone library review works with >=3 songs, persists "Not now" dismiss, and supports AI ask
    for (fname, title, date) in [
        ("extra2.flac", "Phone Dub 2", "2020"),
        ("extra3.flac", "Phone Dub 3", "2021"),
    ] {
        let flac = tagged_flac(&[
            &format!("TITLE={title}"),
            "ARTIST=Phone Artist",
            "GENRE=Electronic",
            &format!("DATE={date}"),
        ]);
        let (st, up) = call_json(
            &http,
            &base,
            &key,
            Method::POST,
            "/v1/library/uploads",
            Some(json!({ "name": fname, "size": flac.len() })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let uid = up["id"].as_str().unwrap().to_string();
        let put_resp = http
            .put(format!("{base}/v1/library/uploads/{uid}?offset=0"))
            .bearer_auth(&key)
            .body(flac)
            .send()
            .await
            .unwrap();
        assert_eq!(put_resp.status().as_u16(), 200);
    }

    let (st, p_rev) = call_json(&http, &base, &key, Method::GET, "/v1/ai/library-review", None).await;
    assert_eq!(st, StatusCode::OK, "phone library review: {p_rev}");
    assert_eq!(p_rev["offer_review"], true);
    assert_eq!(p_rev["dismissed"], false);
    assert!(!p_rev["groups"].as_array().unwrap().is_empty());

    let (st, p_offer) = call_json(
        &http,
        &base,
        &key,
        Method::GET,
        "/v1/ai/library-review?offer=1",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "phone offer=1: {p_offer}");
    assert_eq!(p_offer["offer_review"], true);
    assert!(p_offer["groups"].as_array().unwrap().is_empty());

    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/library-review/dismiss",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, p_rev_dis) = call_json(&http, &base, &key, Method::GET, "/v1/ai/library-review", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p_rev_dis["dismissed"], true);
    assert_eq!(p_rev_dis["offer_review"], false);

    let hide_key = p_rev["groups"][0]["dismiss_key"].as_str().unwrap().to_string();
    let (st, nt_res) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/library-review/not-this",
        Some(json!({ "key": hide_key })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "phone not-this: {nt_res}");
    let (st, p_rev_after_nt) =
        call_json(&http, &base, &key, Method::GET, "/v1/ai/library-review", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !p_rev_after_nt["groups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["dismiss_key"] == hide_key),
        "phone not-this must stay hidden on re-open: {p_rev_after_nt}"
    );

    *ai_state.mode.lock().unwrap() = Mode::OkOpenAi;
    let (st, p_ai_rev) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/library-review/ask",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "phone AI library review: {p_ai_rev}");
    assert_eq!(p_ai_rev["collections"][0]["title"], "#jungle");
    let tg_reason = p_ai_rev["tag_groups"][0]["reason"].as_str().unwrap_or("");
    assert!(
        tg_reason.contains("#dub"),
        "phone tag group reason must show proposed tags: {tg_reason}"
    );
    assert!(!tg_reason.contains("Uses your tag spelling"));
    assert!(
        p_ai_rev["missing_music"].as_array().unwrap().is_empty(),
        "library song 'Mono Dub' must not be offered as missing_music: {p_ai_rev}"
    );

    drop(phone);
}

#[tokio::test]
async fn phone_library_review_drops_library_hits_and_leaves_out_genres() {
    let (_ai_state, ai_url, _ai_task) = spawn_fake_ai().await;

    // Fake TIDAL catalog server returning both a song already on the phone ("Mono Dub" by "Phone Artist")
    // and a genuinely missing song ("LesAlpx" by "Floating Points").
    let tidal_app = Router::new().route(
        "/v1/search",
        get(|| async {
            Json(json!({
                "tracks": {
                    "items": [
                        {
                            "id": 1001,
                            "title": "Mono Dub",
                            "duration": 180,
                            "artist": { "id": 10, "name": "Phone Artist" },
                            "artists": [{ "id": 10, "name": "Phone Artist" }],
                            "album": { "id": 20, "title": "Mono Album", "cover": null },
                            "audioQuality": "LOSSLESS"
                        },
                        {
                            "id": 777,
                            "title": "LesAlpx",
                            "duration": 281,
                            "artist": { "id": 11, "name": "Floating Points" },
                            "artists": [{ "id": 11, "name": "Floating Points" }],
                            "album": { "id": 21, "title": "Crush", "cover": null },
                            "audioQuality": "LOSSLESS"
                        }
                    ]
                }
            }))
        }),
    );
    let tidal_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tidal_addr = tidal_listener.local_addr().unwrap();
    let _tidal_task = tokio::spawn(async move {
        let _ = axum::serve(tidal_listener, tidal_app).await;
    });

    // Custom AI returning a genre rule (must be dropped on phone), a year-range+tag rule (must be kept),
    // and missing_music query matching both the library song and the missing TIDAL song.
    let custom_ai = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            let content = json!({
                "reply": "Phone library review.",
                "collections": [
                    {
                        "title": "Genre only",
                        "rules": { "rules": [{ "field": "genre", "op": "is", "value": "Dub" }], "limit": 50 }
                    },
                    {
                        "title": "Zero matches 1920s",
                        "rules": {
                            "rules": [{ "field": "year", "op": "between", "value": 1920, "to": 1925 }],
                            "matches": "all",
                            "limit": 50
                        }
                    },
                    {
                        "title": "Dub 1975-1985",
                        "rules": {
                            "tags": ["dub"],
                            "rules": [{ "field": "year", "op": "between", "value": 1975, "to": 1985 }],
                            "matches": "all",
                            "limit": 50
                        }
                    }
                ],
                "tag_groups": [],
                "missing_music": [{ "kind": "song", "query": "Mono", "artist": "Phone Artist" }]
            })
            .to_string();
            Json(json!({ "choices": [{ "message": { "content": content } }] }))
        }),
    );
    let ai_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let custom_ai_addr = ai_listener.local_addr().unwrap();
    let _custom_ai_task = tokio::spawn(async move {
        let _ = axum::serve(ai_listener, custom_ai).await;
    });
    let _ = ai_url;

    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: Some(PUBKY.into()),
        tidal: pm_offline::phone::TidalConf {
            auth_base: format!("http://{tidal_addr}"),
            login_base: format!("http://{tidal_addr}"),
            v1_base: format!("http://{tidal_addr}/v1"),
            browser: None,
            device: None,
        },
    })
    .unwrap();
    let sess: pm_sources::tidal::full::Session = serde_json::from_value(json!({
        "access_token": "tok",
        "refresh_token": "ref",
        "expires_at": pm_sources::now_unix() + 3600,
        "user_id": "u1",
        "country": "GB",
    }))
    .unwrap();
    pm_sources::tidal::full::update(phone.store().as_ref(), |st| {
        st.enabled = true;
        st.session = Some(sess);
    });

    let key = phone.key().to_string();
    let (addr, _srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    // Even with TIDAL enabled, an empty phone library (< 3 songs) must not offer review
    let (st, empty_rev) = call_json(&http, &base, &key, Method::GET, "/v1/ai/library-review", None).await;
    assert_eq!(st, StatusCode::OK, "empty phone review: {empty_rev}");
    assert_eq!(
        empty_rev["offer_review"], false,
        "phone with 0 songs must not offer review even with TIDAL enabled: {empty_rev}"
    );

    // Upload "Mono Dub" by "Phone Artist" (year 1980) and tag it #dub
    let flac = tagged_flac(&[
        "TITLE=Mono Dub",
        "ARTIST=Phone Artist",
        "DATE=1980",
        &format!("MUSICBRAINZ_TRACKID={MBID_PHONE}"),
    ]);
    let (st, up) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/library/uploads",
        Some(json!({ "name": "mono.flac", "size": flac.len() })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let uid = up["id"].as_str().unwrap().to_string();
    let put_resp = http
        .put(format!("{base}/v1/library/uploads/{uid}?offset=0"))
        .bearer_auth(&key)
        .body(flac)
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status().as_u16(), 200);

    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/tags",
        Some(json!({ "uri": format!("https://musicbrainz.org/recording/{MBID_PHONE}"), "label": "dub" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = call_json(
        &http,
        &base,
        &key,
        Method::PUT,
        "/v1/ai/settings",
        Some(json!({
            "enabled": true,
            "provider": "openai_compatible",
            "base_url": format!("http://{custom_ai_addr}/v1"),
            "model": "m1",
            "api_key": "sk-test"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, p_ai_rev) = call_json(
        &http,
        &base,
        &key,
        Method::POST,
        "/v1/ai/library-review/ask",
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "phone review: {p_ai_rev}");
    assert_eq!(
        p_ai_rev["collections"].as_array().unwrap().len(),
        1,
        "genre-only rule must be left out on phone: {p_ai_rev}"
    );
    assert_eq!(p_ai_rev["collections"][0]["title"], "#dub, 1975 to 1985");
    assert_eq!(p_ai_rev["collections"][0]["matched_count"], 1);
    let missing = p_ai_rev["missing_music"].as_array().unwrap();
    assert_eq!(
        missing.len(),
        1,
        "only LesAlpx kept, Mono Dub dropped: {p_ai_rev}"
    );
    assert_eq!(missing[0]["title"], "LesAlpx");
}
