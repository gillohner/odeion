//! A zone playing into a pull output: the HTTP WAV stream is the exact PCM
//! of the source, and a listener is required. A fake Linn DS (OpenHome) fetches it the way
//! Linn's pipeline does.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use pm_api::{router, NodeSettings, NodeState};
use pm_audio::PipelineConfig;
use pm_library::Library;
use pm_zones::{OutputRegistry, ZoneId};
use tower::ServiceExt;

fn write_wav(path: &std::path::Path, frames: usize) -> Vec<u8> {
    let spec = hound::WavSpec {
        channels: 2,
        sample_rate: 48_000,
        bits_per_sample: 24,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).unwrap();
    let mut pcm = Vec::new();
    for i in 0..frames * 2 {
        let s = ((i as i64 * 7919) % (1 << 24)) as i32 - (1 << 23);
        w.write_sample(s).unwrap();
        pcm.extend_from_slice(&s.to_le_bytes()[..3]);
    }
    w.finalize().unwrap();
    pcm
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pull_stream_is_the_exact_pcm() {
    let dir = tempfile::tempdir().unwrap();
    let wav = dir.path().join("a.wav");
    let pcm = write_wav(&wav, 20_000);
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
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
    let app = router(s.clone());
    let req = Request::builder()
        .method("POST")
        .uri("/v1/outputs/pull")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"name":"living"}"#))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let zone = s.zones.get(&ZoneId::new("stream-living")).unwrap();
    assert_eq!(zone.output().id().0, "pull:living");

    // Enqueue the file and play; the sink waits for a listener.
    let req = Request::builder()
        .method("POST")
        .uri("/v1/zones/stream-living/queue")
        .header("content-type", "application/json")
        .body(Body::from(format!(
            r#"{{"items":[{{"uri":"{}"}}],"replace":true,"play":true}}"#,
            wav.display()
        )))
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/outputs/pull/living/stream.wav")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["content-type"], "audio/wav");
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[0..4], b"RIFF");
    assert_eq!(&body[36..40], b"data");
    assert_eq!(&body[44..], &pcm[..], "stream PCM differs from the source");
    let st = zone.wait_stopped().await;
    assert_eq!(st.error, None);

    // Unknown stream and duplicate names.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/outputs/pull/nope/stream.wav")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    let req = Request::builder()
        .method("POST")
        .uri("/v1/outputs/pull")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"name":"living"}"#))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(req).await.unwrap().status(),
        StatusCode::CONFLICT
    );
}

/// With an API token set, renderers open a pull stream with that stream's key (`?k=`), which
/// opens nothing else; the token still works too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renderers_open_pull_streams_with_the_stream_key_only() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: Some("secret".into()),
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://192.168.1.2:7788".into(),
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
    let app = router(s.clone());
    let get = |uri: String| {
        let app = app.clone();
        async move {
            app.oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status()
        }
    };
    let req = Request::builder()
        .method("POST")
        .uri("/v1/outputs/pull")
        .header("content-type", "application/json")
        .header("authorization", "Bearer secret")
        .body(Body::from(r#"{"name":"tv"}"#))
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);

    // The URL handed out carries the key, never the token.
    let url = s.pull_url("tv");
    assert!(
        url.starts_with("http://192.168.1.2:7788/v1/outputs/pull/tv/stream.wav?k="),
        "{url}"
    );
    assert!(!url.contains("secret"));
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/outputs/pull/tv/url")
                .header("authorization", "Bearer secret")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["url"],
        url
    );

    // No key, a wrong key, or another stream's key: refused.
    assert_eq!(
        get("/v1/outputs/pull/tv/stream.wav".into()).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        get("/v1/outputs/pull/tv/stream.wav?k=00".into()).await,
        StatusCode::UNAUTHORIZED
    );
    let other = s.stream_key("kitchen");
    assert_eq!(
        get(format!("/v1/outputs/pull/tv/stream.wav?k={other}")).await,
        StatusCode::UNAUTHORIZED
    );
    // The key opens nothing but its stream.
    let key = s.stream_key("tv");
    assert_eq!(get(format!("/v1/info?k={key}")).await, StatusCode::UNAUTHORIZED);
    // The right key passes (nothing plays yet, so the stream waits for a zone and gives up).
    let nope = s.stream_key("nope");
    assert_eq!(
        get(format!("/v1/outputs/pull/nope/stream.wav?k={nope}")).await,
        StatusCode::NOT_FOUND
    );
    // Covers for TV screens: their own key per album.
    let art = s.art_url(7);
    assert!(art.starts_with("http://192.168.1.2:7788/v1/art/7?k="), "{art}");
    let path = art.trim_start_matches("http://192.168.1.2:7788").to_string();
    assert_eq!(get(path).await, StatusCode::NOT_FOUND); // right key, no such album
    assert_eq!(get(format!("/v1/art/7?k={key}")).await, StatusCode::UNAUTHORIZED);
    // Keys survive a restart: they come from a secret kept in the library.
    drop(app);
    let again = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: Some("secret".into()),
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: "http://192.168.1.2:7788".into(),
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
    assert_eq!(again.stream_key("tv"), key);
}

/// What Linn's WAV codec (ohPipeline `CodecWav`) makes of a stream's start, ported line by line:
/// where the audio starts, and how many bytes it plays (`None`: a continuous stream). Chunk sizes
/// are 32-bit and an odd one is rounded up, so `0xFFFFFFFF` wraps to 0.
fn openhome_wav(b: &[u8]) -> Result<(usize, Option<u32>), String> {
    let u32_at = |i: usize| -> Result<u32, String> {
        b.get(i..i + 4)
            .map(|x| u32::from_le_bytes([x[0], x[1], x[2], x[3]]))
            .ok_or_else(|| "stream ended in the header".to_string())
    };
    if b.get(0..4) != Some(b"RIFF") || b.get(8..12) != Some(b"WAVE") {
        return Err("not recognised as WAV".into());
    }
    let file_size = u32_at(4)?; // 0: continuous stream
    let mut i = 12;
    let mut find = |id: &[u8]| -> Result<(usize, u32), String> {
        loop {
            let bytes = u32_at(i + 4)?;
            let bytes = bytes.wrapping_add(bytes % 2);
            let at = i + 8;
            if b.get(i..i + 4) == Some(id) {
                i = at + bytes as usize;
                return Ok((at, bytes));
            }
            i = at + bytes as usize;
        }
    };
    let (fmt_at, fmt_bytes) = find(b"fmt ")?;
    if ![16, 18, 40].contains(&fmt_bytes) {
        return Err("CodecStreamCorrupt: fmt size".into());
    }
    let audio_format = u16::from_le_bytes([b[fmt_at], b[fmt_at + 1]]);
    if audio_format != 1 && audio_format != 0xfffe {
        return Err("CodecStreamFeatureUnsupported".into());
    }
    let channels = u16::from_le_bytes([b[fmt_at + 2], b[fmt_at + 3]]) as u32;
    let bits = u16::from_le_bytes([b[fmt_at + 14], b[fmt_at + 15]]) as u32;
    let sample_bytes = channels * (bits / 8);
    let (data_at, data_bytes) = find(b"data")?;
    let total = (file_size != 0).then(|| data_bytes - data_bytes % sample_bytes);
    Ok((data_at, total))
}

#[test]
fn the_usual_live_wav_header_ends_at_once_on_a_linn_and_the_continuous_one_plays() {
    let fmt = pm_model::AudioFormat::pcm(44_100, 16, 2);
    let (_, plays) = openhome_wav(&pm_zones::outputs::wav_header(fmt)).unwrap();
    assert_eq!(
        plays,
        Some(0),
        "0xFFFFFFFF wraps: the Linn ends the stream before its first sample"
    );
    let (at, plays) = openhome_wav(&pm_zones::outputs::wav_header_continuous(fmt)).unwrap();
    assert_eq!((at, plays), (44, None), "RIFF size 0: continuous");
}

/// One HTTP/1.1 GET as Linn's pipeline sends it (or, with `keep_alive`, as most other clients
/// do: no `Connection: close`); returns the status line, the headers and a reader positioned at
/// the body (de-chunked when the answer is chunked).
fn linn_get(
    addr: std::net::SocketAddr,
    path: &str,
    keep_alive: bool,
) -> (String, Vec<String>, Box<dyn std::io::Read>) {
    use std::io::{BufRead, BufReader, Write};
    let mut s = std::net::TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(std::time::Duration::from_secs(20)))
        .unwrap();
    write!(
        s,
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nUser-Agent: LWIP/1.4.2-linn\r\n{}Icy-MetaData: 1\r\nRange: bytes=0-\r\n\r\n",
        if keep_alive { "" } else { "Connection: close\r\n" }
    )
    .unwrap();
    let mut r = BufReader::new(s);
    let mut status = String::new();
    r.read_line(&mut status).unwrap();
    let mut headers = Vec::new();
    loop {
        let mut l = String::new();
        r.read_line(&mut l).unwrap();
        if l == "\r\n" || l.is_empty() {
            break;
        }
        headers.push(l.trim().to_ascii_lowercase());
    }
    let chunked = headers.iter().any(|h| h == "transfer-encoding: chunked");
    // A Linn DS stops on a chunked live stream (the owner's Klimax DS, 0.2.0)
    assert!(
        !(chunked && path.ends_with("live.wav")),
        "a Linn does not play a chunked stream: {status} {headers:?}"
    );
    let body: Box<dyn std::io::Read> = if chunked {
        Box::new(Dechunk {
            r,
            left: 0,
            done: false,
        })
    } else {
        Box::new(r)
    };
    (status.trim().to_string(), headers, body)
}

/// HTTP/1.1 chunked transfer decoding (Linn's `ReaderHttpChunked`).
struct Dechunk<R: std::io::BufRead> {
    r: R,
    left: usize,
    done: bool,
}

impl<R: std::io::BufRead> std::io::Read for Dechunk<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.done {
            return Ok(0);
        }
        if self.left == 0 {
            let mut line = String::new();
            self.r.read_line(&mut line)?;
            if line == "\r\n" {
                line.clear();
                self.r.read_line(&mut line)?;
            }
            let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or(""), 16)
                .map_err(|e| std::io::Error::other(format!("chunk size {line:?}: {e}")))?;
            if size == 0 {
                self.done = true;
                return Ok(0);
            }
            self.left = size;
        }
        let n = buf.len().min(self.left);
        let n = self.r.read(&mut buf[..n])?;
        self.left -= n;
        Ok(n)
    }
}

/// A fake Linn DS: it fetches a live stream as Linn's pipeline does (ohPipeline `ProtocolHttp`).
/// No Content-Length means live: it reads the start to recognise the codec, closes the
/// connection, and opens it again once its pipeline is ready. The second connection must get the
/// stream from the top, with a header its WAV codec reads as continuous, and every sample.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_linn_that_reconnects_after_reading_the_start_plays_every_sample() {
    use std::io::Read;
    let dir = tempfile::tempdir().unwrap();
    let wav = dir.path().join("a.wav");
    let pcm = write_wav(&wav, 40_000);
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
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
    let app = router(s.clone());
    let req = Request::builder()
        .method("POST")
        .uri("/v1/outputs/pull")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"name":"linn"}"#))
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(pm_api::serve_listener(s.clone(), listener));
    let req = Request::builder()
        .method("POST")
        .uri("/v1/zones/stream-linn/queue")
        .header("content-type", "application/json")
        .body(Body::from(format!(
            r#"{{"items":[{{"uri":"{}"}}],"replace":true,"play":true}}"#,
            wav.display()
        )))
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);

    let heard = tokio::task::spawn_blocking(move || {
        let path = "/v1/outputs/pull/linn/live.wav";
        // First connection: recognise the stream from its first bytes, then hang up
        let (status, headers, mut body) = linn_get(addr, path, false);
        assert!(status.starts_with("HTTP/1.0 200"), "{status}");
        assert!(
            !headers.iter().any(|h| h.starts_with("content-length")),
            "live: no length {headers:?}"
        );
        assert!(
            headers.iter().any(|h| h.starts_with("content-type: audio/wav")),
            "{headers:?}"
        );
        let mut start = vec![0u8; 8 * 1024];
        body.read_exact(&mut start).unwrap();
        let (at, plays) = openhome_wav(&start).unwrap();
        assert_eq!(plays, None, "the Linn must see a continuous stream");
        assert_eq!(&start[at..at + 64], &pcm[..64]);
        drop(body);
        // The pipeline is ready: open it again and play. This time as a keep-alive client: the
        // answer is still HTTP/1.0, unchunked, says it closes, and ends when the zone stops.
        let (status, headers, mut body) = linn_get(addr, path, true);
        assert!(
            status.starts_with("HTTP/1.0 200"),
            "the stream waited for the Linn: {status}"
        );
        assert!(
            headers.iter().any(|h| h == "connection: close")
                && !headers.iter().any(|h| h.starts_with("transfer-encoding")),
            "{headers:?}"
        );
        let mut all = Vec::new();
        body.read_to_end(&mut all).unwrap();
        let (at, plays) = openhome_wav(&all).unwrap();
        assert_eq!(plays, None);
        (all.split_off(at), pcm)
    })
    .await
    .unwrap();
    let (got, pcm) = heard;
    assert_eq!(got.len(), pcm.len(), "every byte, from the first");
    assert!(got == pcm, "the PCM differs from the source");
    let zone = s.zones.get(&ZoneId::new("stream-linn")).unwrap();
    let st = zone.wait_stopped().await;
    assert_eq!(st.error, None, "{st:?}");
}

/// The stream an OpenHome renderer gets when the track fits (`sized.wav`): a WAV file of fixed
/// size, so a Linn's own Pause holds it (on a live stream it plays on). The answer is HTTP/1.0,
/// unchunked, with a Content-Length equal to the RIFF header's sizes plus the header; it ends
/// early when the zone stops, with every sample from the first.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sized_stream_says_its_length_and_carries_every_sample() {
    use std::io::Read;
    let dir = tempfile::tempdir().unwrap();
    let wav = dir.path().join("a.wav");
    let pcm = write_wav(&wav, 40_000);
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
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
    let app = router(s.clone());
    let req = Request::builder()
        .method("POST")
        .uri("/v1/outputs/pull")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"name":"linn"}"#))
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(pm_api::serve_listener(s.clone(), listener));
    let req = Request::builder()
        .method("POST")
        .uri("/v1/zones/stream-linn/queue")
        .header("content-type", "application/json")
        .body(Body::from(format!(
            r#"{{"items":[{{"uri":"{}"}}],"replace":true,"play":true}}"#,
            wav.display()
        )))
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);

    let heard = tokio::task::spawn_blocking(move || {
        let (status, headers, mut body) = linn_get(addr, "/v1/outputs/pull/linn/sized.wav", true);
        assert!(status.starts_with("HTTP/1.0 200"), "{status}");
        assert!(
            !headers.iter().any(|h| h.starts_with("transfer-encoding")),
            "{headers:?}"
        );
        let fmt = pm_model::AudioFormat::pcm(48_000, 24, 2);
        let (_, len) = pm_zones::outputs::wav_header_sized_stream(fmt);
        assert!(
            headers.iter().any(|h| *h == format!("content-length: {len}")),
            "the length of the file: {headers:?}"
        );
        let mut all = Vec::new();
        let mut buf = [0u8; 65536];
        loop {
            match body.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => all.extend_from_slice(&buf[..n]),
            }
        }
        let (at, plays) = openhome_wav(&all).unwrap();
        assert_eq!(at, 44);
        assert_eq!(plays.map(u64::from), Some(len - 44), "a file of that size");
        (all.split_off(at), pcm)
    })
    .await
    .unwrap();
    let (got, pcm) = heard;
    assert_eq!(got.len(), pcm.len(), "every byte, from the first");
    assert!(got == pcm, "the PCM differs from the source");
    let zone = s.zones.get(&ZoneId::new("stream-linn")).unwrap();
    let st = zone.wait_stopped().await;
    assert_eq!(st.error, None, "{st:?}");
}

/// A stopped Linn polls its old URI every 15 s, and the node held each request for a stream: one
/// that was waiting when the next stream opened took it, and the Linn dropped it ("listener went
/// away", NUC 2026-10-30). Now that request is answered 410 at once, and the fetch the Linn makes
/// after SetAVTransportURI gets the new stream from its first byte.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stale_linn_request_does_not_take_the_new_stream() {
    use pm_model::{AudioBlock, AudioFormat};
    use pm_zones::Output;
    use std::io::Read;
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.path().join("art"),
            mirror_dir: dir.path().join("homeserver"),
            pipeline: PipelineConfig::default(),
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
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
    // The renderer's stream, as the node makes it for a UPnP renderer
    let pull = s.pull_output("klimax");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(pm_api::serve_listener(s.clone(), listener));
    let fmt = AudioFormat::pcm(44_100, 16, 2);
    let path = "/v1/outputs/pull/klimax/live.wav";
    // The last session ended; the stopped Linn asks again for its old URI
    drop(pm_stream::block_on(pull.open(fmt)).unwrap());
    let old = pull.generation();
    let stale = tokio::task::spawn_blocking(move || {
        let t = std::time::Instant::now();
        let (status, _, _) = linn_get(addr, path, false);
        (status, t.elapsed())
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    // Play: the node opens the next stream, then the Linn fetches it
    let mut sink = pm_stream::block_on(pull.open(fmt)).unwrap();
    let samples: Vec<i32> = (0..4410 * 2).map(|i| (i % 1000) - 500).collect();
    let writer = std::thread::spawn(move || {
        sink.write(&AudioBlock::pcm_i32(fmt, samples)).unwrap();
        sink
    });
    let (status, took) = stale.await.unwrap();
    assert!(
        status.starts_with("HTTP/1.0 410") || status.starts_with("HTTP/1.1 410"),
        "{status}"
    );
    assert!(
        took < std::time::Duration::from_secs(2),
        "answered at once: {took:?}"
    );
    // It asks again at once, now after the new stream opened: its URL names the old stream, so
    // it is answered again (review of #181)
    let again = tokio::task::spawn_blocking(move || {
        let t = std::time::Instant::now();
        let (status, _, _) = linn_get(addr, &format!("{path}?g={old}"), false);
        (status, t.elapsed())
    })
    .await
    .unwrap();
    assert!(again.0.contains(" 410"), "{again:?}");
    assert!(again.1 < std::time::Duration::from_secs(2), "{again:?}");
    let new = pull.generation();
    let first = tokio::task::spawn_blocking(move || {
        let (status, _, mut body) = linn_get(addr, &format!("{path}?g={new}"), false);
        assert!(
            status.starts_with("HTTP/1.0 200"),
            "the fresh fetch plays: {status}"
        );
        let mut start = vec![0u8; 44 + 4];
        body.read_exact(&mut start).unwrap();
        start[44..].to_vec()
    })
    .await
    .unwrap();
    // The first sample, as the zone wrote it (16-bit LE)
    assert_eq!(first, [0x0c, 0xfe, 0x0d, 0xfe], "from the first byte");
    drop(writer.join().unwrap());
}

/// What Linn's pipeline makes of a DSF file's header (ohPipeline `CodecDsdDsf`): the chunks in
/// this order, stereo, blocks of 4096, and sizes that agree, since it cuts the last block's
/// padding by them and asserts they do. Gives the header's length, the audio's bytes, the DSD
/// bytes per channel and the bit rate.
fn openhome_dsf(b: &[u8]) -> Result<(usize, u64, u64, u32), String> {
    let u32_at = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
    let u64_at = |i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
    if &b[..4] != b"DSD " || u64_at(4) != 28 {
        return Err("DSD chunk".into());
    }
    if &b[28..32] != b"fmt " || u64_at(32) != 52 || &b[80..84] != b"data" {
        return Err("chunk order".into());
    }
    let (channels, rate, bits) = (u32_at(52), u32_at(56), u32_at(60));
    if (channels, bits, u32_at(72)) != (2, 1, 4096) {
        return Err(format!(
            "{channels} channels, {bits} bits, blocks of {}",
            u32_at(72)
        ));
    }
    let (samples, audio) = (u64_at(64), u64_at(84) - 12);
    let playable = samples / 8 * 2;
    if audio % 8192 != 0 || audio < playable || audio - playable >= 8192 {
        return Err(format!("ASSERT: {audio} bytes for {playable}"));
    }
    if u64_at(12) != 92 + audio {
        return Err("file size".into());
    }
    Ok((92, audio, samples / 8, rate))
}

/// How a fake Linn takes a DSD file.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Dsd {
    Plays,
    /// It answers Play and stops: no codec of its recognises the file.
    Stops,
    /// The same, but it takes the whole file before.
    Chokes,
    /// It takes the file and never says whether it plays.
    Loads,
    /// It refuses the address (UPnP error 714, illegal MIME type).
    RefusesUri,
}

/// A file the fake Linn played (or began to).
#[derive(Clone, Default)]
struct Heard {
    /// `song.dsf`, `sized.wav`.
    file: String,
    mime: String,
    length: u64,
    body: Vec<u8>,
    /// Played to its end, not stopped before.
    to_the_end: bool,
}

#[derive(Default)]
struct LinnState {
    transport: &'static str,
    uri: String,
    /// Changes with every Stop and every new address: the player before it ends.
    run: u64,
    log: Vec<String>,
    /// How often it told the node that it plays.
    said_playing: u32,
    heard: Vec<Heard>,
}

/// A fake Linn player: an AVTransport and the pipeline behind it. It fetches an address when it
/// is set (reads the start, hangs up, then answers) and again to play it, holds the connection
/// over a Pause, and says STOPPED when the file has played out.
struct FakeLinn {
    dsd: Dsd,
    at: std::sync::Mutex<LinnState>,
}

impl FakeLinn {
    /// Answers on the returned address.
    fn serve(dsd: Dsd) -> (std::sync::Arc<Self>, String) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/av", listener.local_addr().unwrap());
        let linn = std::sync::Arc::new(Self {
            dsd,
            at: Default::default(),
        });
        linn.at.lock().unwrap().transport = "STOPPED";
        let l = linn.clone();
        std::thread::spawn(move || {
            for s in listener.incoming().flatten() {
                let l = l.clone();
                std::thread::spawn(move || l.control(s));
            }
        });
        (linn, url)
    }

    fn log(&self) -> Vec<String> {
        self.at.lock().unwrap().log.clone()
    }

    fn heard(&self) -> Vec<Heard> {
        self.at.lock().unwrap().heard.clone()
    }

    /// Somebody presses Stop on it.
    fn stop_by_hand(&self) {
        let mut at = self.at.lock().unwrap();
        (at.run, at.transport) = (at.run + 1, "STOPPED");
    }

    fn control(self: std::sync::Arc<Self>, s: std::net::TcpStream) {
        use std::io::{BufRead, BufReader, Read, Write};
        let mut r = BufReader::new(s);
        let (mut action, mut length) = (String::new(), 0);
        loop {
            let mut l = String::new();
            if r.read_line(&mut l).unwrap_or(0) == 0 || l == "\r\n" {
                break;
            }
            let (k, v) = l.split_once(':').unwrap_or((&l, ""));
            match k.to_ascii_lowercase().as_str() {
                "soapaction" => action = v.trim().trim_matches('"').rsplit('#').next().unwrap().into(),
                "content-length" => length = v.trim().parse().unwrap(),
                _ => {}
            }
        }
        let mut body = vec![0u8; length];
        r.read_exact(&mut body).unwrap();
        let body = String::from_utf8(body).unwrap();
        let (status, answer) = match self.act(&action, &body) {
            Ok(out) => ("200 OK", format!("<u:{action}Response>{out}</u:{action}Response>")),
            Err(code) => (
                "500 Internal Server Error",
                format!("<s:Fault><detail><UPnPError><errorCode>{code}</errorCode></UPnPError></detail></s:Fault>"),
            ),
        };
        let xml = format!("<s:Envelope><s:Body>{answer}</s:Body></s:Envelope>");
        let _ = write!(
            r.get_mut(),
            "HTTP/1.1 {status}\r\nContent-Type: text/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
            xml.len()
        );
    }

    fn act(self: &std::sync::Arc<Self>, action: &str, body: &str) -> Result<String, u32> {
        if action == "GetTransportInfo" {
            let mut at = self.at.lock().unwrap();
            let t = at.transport;
            at.said_playing += u32::from(t == "PLAYING");
            return Ok(format!(
                "<CurrentTransportState>{t}</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus>"
            ));
        }
        let uri = body
            .split_once("<CurrentURI>")
            .and_then(|(_, b)| b.split_once("</CurrentURI>"))
            .map(|(u, _)| u.replace("&amp;", "&"));
        let mut at = self.at.lock().unwrap();
        let file = uri
            .as_deref()
            .and_then(|u| u.split('?').next()?.rsplit('/').next());
        at.log.push(match file {
            Some(f) => format!("{action} {f}"),
            None => action.to_string(),
        });
        match action {
            "Stop" => (at.run, at.transport) = (at.run + 1, "STOPPED"),
            "SetAVTransportURI" => {
                let uri = uri.expect("an address");
                if self.dsd == Dsd::RefusesUri && uri.contains(".dsf") {
                    return Err(714);
                }
                (at.run, at.uri) = (at.run + 1, uri.clone());
                drop(at);
                use std::io::Read;
                let (_, _, mut b) = Self::get(&uri);
                let _ = b.read_exact(&mut [0u8; 8 * 1024]);
            }
            "Play" if at.transport == "PAUSED_PLAYBACK" => at.transport = "PLAYING",
            "Play" => {
                at.transport = "TRANSITIONING";
                let (l, run, uri) = (self.clone(), at.run, at.uri.clone());
                std::thread::spawn(move || l.play(run, &uri));
            }
            "Pause" => at.transport = "PAUSED_PLAYBACK",
            _ => {}
        }
        Ok(String::new())
    }

    fn get(uri: &str) -> (String, Vec<String>, Box<dyn std::io::Read>) {
        let (host, path) = uri.strip_prefix("http://").unwrap().split_once('/').unwrap();
        linn_get(host.parse().unwrap(), &format!("/{path}"), false)
    }

    fn play(&self, run: u64, uri: &str) {
        use std::io::Read;
        let wait = || std::thread::sleep(std::time::Duration::from_millis(10));
        let (_, headers, mut body) = Self::get(uri);
        let length = headers
            .iter()
            .find_map(|h| h.strip_prefix("content-length: ")?.parse().ok())
            .unwrap_or(0);
        let mut start = [0u8; 4];
        let read = body.read_exact(&mut start).is_ok();
        {
            let mut at = self.at.lock().unwrap();
            if at.run != run {
                return;
            }
            at.heard.push(Heard {
                file: uri.split('?').next().unwrap().rsplit('/').next().unwrap().into(),
                mime: headers
                    .iter()
                    .find_map(|h| h.strip_prefix("content-type: "))
                    .unwrap_or_default()
                    .to_string(),
                length,
                body: start.to_vec(),
                to_the_end: false,
            });
            at.transport = match (&start, self.dsd) {
                (b"DSD ", Dsd::Loads) => "TRANSITIONING",
                (b"RIFF", _) | (b"DSD ", Dsd::Plays) if read => "PLAYING",
                _ => "STOPPED",
            };
            if at.transport == "STOPPED" && self.dsd != Dsd::Chokes {
                return;
            }
        }
        let began = std::time::Instant::now();
        let mut buf = [0u8; 16 * 1024];
        loop {
            let (now, transport) = {
                let at = self.at.lock().unwrap();
                (at.run, at.transport)
            };
            if now != run {
                return;
            }
            if transport == "PAUSED_PLAYBACK" {
                wait();
                continue;
            }
            let n = body.read(&mut buf).unwrap_or(0);
            let mut at = self.at.lock().unwrap();
            if n == 0 || at.run != run {
                break;
            }
            at.heard.last_mut().unwrap().body.extend_from_slice(&buf[..n]);
        }
        // The file has come; it plays for as long as it says
        let heard = self.heard().pop().unwrap();
        if let Ok((_, _, frames, rate)) =
            openhome_dsf(&heard.body[..heard.body.len().max(92).min(heard.body.len())])
        {
            let plays = std::time::Duration::from_secs_f64(frames as f64 * 8.0 / f64::from(rate));
            while began.elapsed() < plays && self.at.lock().unwrap().run == run {
                wait();
            }
        }
        let mut at = self.at.lock().unwrap();
        if at.run == run {
            at.transport = "STOPPED";
            at.heard.last_mut().unwrap().to_the_end = true;
        }
    }
}

/// A node with a zone on a fake Linn that lists DSF and DFF, as a Klimax DS3 does.
async fn linn_zone(
    dir: &std::path::Path,
    dsd: Dsd,
) -> (
    std::sync::Arc<NodeState>,
    std::sync::Arc<pm_zones::Zone>,
    std::sync::Arc<FakeLinn>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let db = dir.join("lib.sqlite");
    let s = NodeState::new(
        NodeSettings {
            name: "t".into(),
            version: "0".into(),
            db_path: db.clone(),
            scan_folders: vec![],
            art_dir: dir.join("art"),
            mirror_dir: dir.join("homeserver"),
            pipeline: PipelineConfig {
                dither: false,
                ..Default::default()
            },
            token: None,
            subsonic_user: "pubky".into(),
            pubky: Default::default(),
            public_url: format!("http://{addr}"),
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
    tokio::spawn(pm_api::serve_listener(s.clone(), listener));
    let (linn, av) = FakeLinn::serve(dsd);
    let sinks = ["wav", "x-wav", "dsf", "x-dsf", "dff", "x-dff"].map(|m| format!("http-get:*:audio/{m}:*"));
    let renderer = pm_out_upnp::Renderer {
        udn: "uuid:fake-ds3".into(),
        friendly_name: "Fake Linn".into(),
        manufacturer: Some("Linn Products Ltd".into()),
        model: Some("Klimax DS".into()),
        av_transport: av,
        rendering_control: None,
        connection_manager: None,
        zone_group_topology: None,
        events: Default::default(),
        location: "http://127.0.0.1:9/desc.xml".into(),
    };
    let out = pm_out_upnp::UpnpOutput::new(renderer, s.pull_output("fake-ds3"), s.pull_url("fake-ds3"))
        .with_dsd(&sinks);
    let zone = s.create_zone("Fake Linn", std::sync::Arc::new(out));
    (s, zone, linn)
}

/// A stereo DSD file of `frames` bytes per channel, noise that never repeats: any byte out of
/// place shows. Gives the bytes as the pipeline has them.
fn write_dsd(path: &std::path::Path, multiple: u32, frames: usize) -> Vec<u8> {
    use pm_zones::outputs::{DsdContainer, DsdFile};
    let kind = match path.extension().and_then(|e| e.to_str()) {
        Some("dff") => DsdContainer::Dff,
        _ => DsdContainer::Dsf,
    };
    let mut x = frames as u32 | 1;
    let dsd: Vec<u8> = std::iter::repeat_with(|| {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        x as u8
    })
    .take(frames * 2)
    .collect();
    let mut f = DsdFile::new(
        kind,
        pm_model::AudioFormat::dsd(44_100 * multiple, 2),
        frames as u64,
    );
    let mut file = f.header();
    file.extend(f.push(dsd.clone()));
    std::fs::write(path, file).unwrap();
    dsd
}

fn queue(zone: &pm_zones::Zone, files: &[&std::path::Path]) {
    // (with a length, as the library's songs have: a Linn gets a WAV of fixed size then)
    let items = files.iter().map(|f| pm_zones::QueueItem {
        duration_ms: Some(10_000),
        ..pm_zones::QueueItem::new(f.to_string_lossy())
    });
    zone.enqueue(items.collect(), pm_zones::Insert::End);
    zone.play();
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let end = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while !done() {
        assert!(std::time::Instant::now() < end, "not in time: {what}");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// A Linn gets DSD as it is, each song as a DSF file of its own length that its reader takes,
/// every bit in it; a FLAC or WAV between two of them plays as ever, and the zone ends by itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_linn_gets_dsd_as_files_of_the_songs_length() {
    let dir = tempfile::tempdir().unwrap();
    let path = |n: &str| dir.path().join(n);
    // (lengths that fill no block)
    let first = write_dsd(&path("1.dsf"), 128, 705_605);
    let pcm = write_wav(&path("2.wav"), 264_600);
    let third = write_dsd(&path("3.dff"), 64, 300_001);
    let (_s, zone, linn) = linn_zone(dir.path(), Dsd::Plays).await;
    let mut events = zone.subscribe();
    queue(&zone, &[&path("1.dsf"), &path("2.wav"), &path("3.dff")]);
    let state = tokio::time::timeout(std::time::Duration::from_secs(40), zone.wait_stopped())
        .await
        .expect("the zone ends");
    assert_eq!(state.error, None);
    let heard = linn.heard();
    let files: Vec<&str> = heard.iter().map(|h| h.file.as_str()).collect();
    assert_eq!(files, ["song.dsf", "sized.wav", "song.dsf"]);
    for (h, dsd, rate) in [(&heard[0], &first, 5_644_800), (&heard[2], &third, 2_822_400)] {
        let (at, audio, frames, r) = openhome_dsf(&h.body).unwrap();
        assert_eq!((frames, r), (dsd.len() as u64 / 2, rate));
        assert_eq!(h.length, at as u64 + audio, "Content-Length is the file's");
        assert_eq!(h.mime, "audio/dsf", "as it listed it");
        assert!(h.to_the_end, "stopped before its end");
        assert_eq!(h.body.len() as u64, h.length, "all of it came");
        std::fs::write(path("heard.dsf"), &h.body).unwrap();
        let bits = pm_audio::DsdReader::open(path("heard.dsf"))
            .unwrap()
            .read_all()
            .unwrap();
        assert!(bits == *dsd, "not the song's bits");
    }
    assert!(heard[1].body[44..] == pcm, "the WAV between them");
    let mut bit_perfect = Vec::new();
    while let Ok(e) = events.try_recv() {
        if let pm_zones::ZoneEvent::TrackStarted { signal_path, .. } = e {
            bit_perfect.push(signal_path.headline() == pm_model::Quality::BitPerfect);
        }
    }
    assert_eq!(bit_perfect, [true; 3]);
    assert!(!linn
        .log()
        .iter()
        .any(|l| l.contains("Volume") || l.contains("Mute")));
}

/// Pause holds the Linn on the file; a seek gives it a new one from there, of the length that is
/// left, and the position follows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_linn_playing_dsd_pauses_and_seeks() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("long.dsf");
    let fps = 352_800usize;
    let dsd = write_dsd(&file, 64, fps * 20 + 77);
    let (_s, zone, linn) = linn_zone(dir.path(), Dsd::Plays).await;
    queue(&zone, &[&file]);
    until("a second of it", || {
        linn.heard().first().is_some_and(|h| h.body.len() > fps * 2)
    })
    .await;
    zone.pause();
    until("the pause", || {
        linn.at.lock().unwrap().transport == "PAUSED_PLAYBACK"
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    zone.play();
    until("playing again", || linn.at.lock().unwrap().transport == "PLAYING").await;
    let sets = |l: &FakeLinn| l.log().iter().filter(|a| a.starts_with("SetAV")).count();
    assert_eq!(sets(&linn), 1, "it goes on with what it held: {:?}", linn.log());
    zone.seek_ms(18_000);
    until("a file from there", || linn.heard().len() == 2).await;
    let at = zone.state().now_playing.unwrap().position_ms;
    assert!((18_000..20_000).contains(&at), "{at}");
    let state = tokio::time::timeout(std::time::Duration::from_secs(30), zone.wait_stopped())
        .await
        .expect("the zone ends");
    assert_eq!(state.error, None);
    assert_eq!(sets(&linn), 2, "{:?}", linn.log());
    let rest = &linn.heard()[1];
    assert_eq!(openhome_dsf(&rest.body).unwrap().2, fps as u64 * 2 + 77);
    assert_eq!(rest.body.len() as u64, rest.length);
    std::fs::write(&file, &rest.body).unwrap();
    let bits = pm_audio::DsdReader::open(&file).unwrap().read_all().unwrap();
    assert!(bits == dsd[fps * 18 * 2..], "the song from 18 s on");
}

/// A renderer that lists DSD files but refuses one gets that song as PCM from its start, by
/// itself, and the next one at once; the signal path says why.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_dsd_file_plays_as_pcm_and_is_remembered() {
    // (a song that is all sent before the renderer shows what it makes of it is played, too)
    for (how, seconds) in [
        (Dsd::Stops, 9),
        (Dsd::Chokes, 1),
        (Dsd::RefusesUri, 9),
        (Dsd::RefusesUri, 1),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = |n: &str| dir.path().join(n);
        write_dsd(&path("1.dsf"), 128, 705_600 * seconds);
        write_dsd(&path("2.dff"), 128, 705_600);
        let (_s, zone, linn) = linn_zone(dir.path(), how).await;
        queue(&zone, &[&path("1.dsf"), &path("2.dff")]);
        let why = || {
            let path = zone.state().now_playing?.signal_path;
            path.stages.iter().find(|s| s.name == "dsd_to_pcm")?.note.clone()
        };
        until("PCM", || why().is_some()).await;
        let note = why().unwrap();
        assert!(note.contains("the speaker refused DSD128"), "{how:?}: {note}");
        let state = tokio::time::timeout(std::time::Duration::from_secs(40), zone.wait_stopped())
            .await
            .expect("the zone ends");
        assert_eq!(state.error, None, "{how:?}");
        let sets: Vec<String> = linn
            .log()
            .into_iter()
            .filter_map(|a| a.strip_prefix("SetAVTransportURI ").map(str::to_string))
            .collect();
        assert_eq!(sets, ["song.dsf", "sized.wav"], "{how:?}: asked once");
        // Both songs whole, on one stream: 24/176.4
        let wav = linn.heard().pop().unwrap();
        assert_eq!(wav.file, "sized.wav");
        assert_eq!(wav.body.len() - 44, (seconds + 1) * 176_400 * 6, "{how:?}");
    }
}

/// Somebody stops the Linn at the Linn a moment into a DSD song: the node doesn't start it again,
/// and doesn't take it for a renderer that refuses DSD.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_linn_stopped_at_the_speaker_stays_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("long.dsf");
    write_dsd(&file, 64, 352_800 * 60);
    let (_s, zone, linn) = linn_zone(dir.path(), Dsd::Plays).await;
    queue(&zone, &[&file]);
    until("it says it plays", || linn.at.lock().unwrap().said_playing > 0).await;
    linn.stop_by_hand();
    let state = tokio::time::timeout(std::time::Duration::from_secs(30), zone.wait_stopped())
        .await
        .expect("the zone ends");
    let sets = |l: &FakeLinn| l.log().iter().filter(|a| a.starts_with("SetAV")).count();
    assert_eq!(sets(&linn), 1, "{:?}", linn.log());
    assert!(state.error.is_some());
    // The next song is offered as DSD again
    zone.play();
    until("the song again", || sets(&linn) == 2).await;
    assert_eq!(
        linn.log().iter().rfind(|a| a.starts_with("SetAV")).unwrap(),
        "SetAVTransportURI song.dsf"
    );
}

/// All of a DSD song is sent, and the Linn hasn't said yet what it makes of it, or plays the end
/// out: the zone still takes commands at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_zone_waiting_for_the_end_of_a_dsd_song_takes_commands() {
    for how in [Dsd::Loads, Dsd::Plays] {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("short.dsf");
        write_dsd(&file, 64, 352_800 * 4);
        let (_s, zone, linn) = linn_zone(dir.path(), how).await;
        queue(&zone, &[&file]);
        let all = || {
            linn.heard()
                .first()
                .is_some_and(|h| h.body.len() as u64 == h.length)
        };
        until("all of it", all).await;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert!(
            zone.state().now_playing.is_some(),
            "{how:?}: the song isn't over yet"
        );
        let pressed = std::time::Instant::now();
        zone.stop();
        let stops = || linn.log().iter().filter(|a| *a == "Stop").count();
        until("the Linn is told", || stops() == 2).await;
        let took = pressed.elapsed();
        assert!(took < std::time::Duration::from_secs(1), "{how:?}: {took:?}");
    }
}
