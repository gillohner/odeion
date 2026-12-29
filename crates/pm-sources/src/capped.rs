//! Bounded HTTP response body reads (both blocking and async), so neither an oversized
//! `Content-Length`, an endless chunked stream, nor a trickling upstream answer can fill memory.

use serde::de::DeserializeOwned;
use std::fmt;

/// Maximum general catalog/search JSON answer size (16 MiB).
pub(crate) const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;
/// Maximum lyrics / playback-URL JSON answer size (4 MiB).
pub(crate) const MAX_PLAYBACK_JSON_BYTES: usize = 4 * 1024 * 1024;
/// Maximum auth / session / file-URL JSON answer size (1 MiB).
pub(crate) const MAX_SMALL_JSON_BYTES: usize = 1024 * 1024;

/// The whole-body wait: the stream clients' wait (pm-api `sources::STREAM_WAIT`), which
/// reqwest's blocking `text()` gave the whole body.
const BLOCKING_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

#[derive(Debug)]
pub enum ReadError {
    TooLarge(usize),
    Transport(String),
}

impl fmt::Display for ReadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge(max) => f.write_str(&too_long(*max)),
            Self::Transport(msg) => f.write_str(msg),
        }
    }
}

#[derive(Debug)]
pub(crate) enum JsonError {
    TooLarge(usize),
    Transport(String),
    Decode(serde_json::Error),
}

impl From<ReadError> for JsonError {
    fn from(e: ReadError) -> Self {
        match e {
            ReadError::TooLarge(max) => Self::TooLarge(max),
            ReadError::Transport(msg) => Self::Transport(msg),
        }
    }
}

impl fmt::Display for JsonError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge(max) => f.write_str(&too_long(*max)),
            Self::Transport(msg) => f.write_str(msg),
            Self::Decode(err) => err.fmt(f),
        }
    }
}

/// Read an async `reqwest::Response` as UTF-8 text (replacing invalid sequences), capped at `max`.
pub(crate) async fn text(resp: reqwest::Response, max: usize) -> Result<String, String> {
    bytes(resp, max)
        .await
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .map_err(|e| e.to_string())
}

/// The body of `resp` as text (UTF-8, anything else replaced); an error when it says, or turns
/// out, to be longer than `max` bytes, or takes longer than `BLOCKING_WAIT` to arrive.
pub(crate) fn text_blocking(resp: reqwest::blocking::Response, max: usize) -> Result<String, String> {
    bytes_blocking(resp, max)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .map_err(|e| e.to_string())
}

pub(crate) fn bytes_blocking(resp: reqwest::blocking::Response, max: usize) -> Result<Vec<u8>, ReadError> {
    bytes_blocking_within(resp, max, BLOCKING_WAIT)
}

pub(crate) fn json_blocking<T: DeserializeOwned>(
    resp: reqwest::blocking::Response,
    max: usize,
) -> Result<T, JsonError> {
    let raw = bytes_blocking(resp, max)?;
    serde_json::from_slice(&raw).map_err(JsonError::Decode)
}

pub async fn bytes(mut resp: reqwest::Response, max: usize) -> Result<Vec<u8>, ReadError> {
    if resp.content_length().is_some_and(|n| n > max as u64) {
        return Err(ReadError::TooLarge(max));
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| ReadError::Transport(e.without_url().to_string()))?
    {
        if chunk.len() > max.saturating_sub(out.len()) {
            return Err(ReadError::TooLarge(max));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub(crate) async fn json<T: DeserializeOwned>(resp: reqwest::Response, max: usize) -> Result<T, JsonError> {
    let raw = bytes(resp, max).await?;
    serde_json::from_slice(&raw).map_err(JsonError::Decode)
}

/// Read up to `max` bytes as JSON [`serde_json::Value`], returning `Value::Null` on non-JSON
/// bodies (and on transport failures for non-2xx answers) while always refusing answers over `max`.
pub(crate) async fn lossy_json(
    resp: reqwest::Response,
    max: usize,
    status_ok: bool,
) -> Result<serde_json::Value, ReadError> {
    match bytes(resp, max).await {
        Ok(raw) => Ok(serde_json::from_slice(&raw).unwrap_or(serde_json::Value::Null)),
        Err(ReadError::TooLarge(n)) => Err(ReadError::TooLarge(n)),
        Err(ReadError::Transport(_)) if !status_ok => Ok(serde_json::Value::Null),
        Err(e) => Err(e),
    }
}

fn too_long(max: usize) -> String {
    format!("the answer is longer than {} KiB", max >> 10)
}

/// The body of `resp`, at most `max` bytes, within `wait` (checked after every read, so it ends
/// at most one read wait past it).
fn bytes_blocking_within(
    resp: reqwest::blocking::Response,
    max: usize,
    wait: std::time::Duration,
) -> Result<Vec<u8>, ReadError> {
    use std::io::Read;
    if resp.content_length().is_some_and(|n| n > max as u64) {
        return Err(ReadError::TooLarge(max));
    }
    let deadline = std::time::Instant::now() + wait;
    let mut body = resp.take(max as u64 + 1);
    let mut out = Vec::new();
    let mut chunk = [0u8; 16 << 10];
    loop {
        match body.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(ReadError::Transport(e.to_string())),
        }
        if out.len() > max {
            return Err(ReadError::TooLarge(max));
        }
        if std::time::Instant::now() > deadline {
            return Err(ReadError::Transport("the answer took too long".into()));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};

    /// A server on a free port that answers every connection with `head`, then writes `body`
    /// once, or (`endless`) 16 KiB every 2 ms until the reader goes away.
    fn serve(head: &'static str, body: Vec<u8>, endless: bool) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { return };
                let body = body.clone();
                std::thread::spawn(move || {
                    let mut req = [0u8; 4096];
                    let _ = c.read(&mut req);
                    if c.write_all(head.as_bytes()).is_err() {
                        return;
                    }
                    if !endless {
                        let _ = c.write_all(&body);
                        return;
                    }
                    let chunk = [b'a'; 16 << 10];
                    while c.write_all(&chunk).is_ok() {
                        std::thread::sleep(std::time::Duration::from_millis(2));
                    }
                });
            }
        });
        url
    }

    const OPEN_ENDED: &str = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n";

    #[test]
    fn a_playlist_is_read_up_to_its_size_and_no_further() {
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap();
        let r = client
            .get(serve(OPEN_ENDED, b"#EXTM3U\n".to_vec(), false))
            .send()
            .unwrap();
        assert_eq!(super::text_blocking(r, 100 << 10).unwrap(), "#EXTM3U\n");
        // An endless answer stops at the limit, not at the client's timeout
        let r = client.get(serve(OPEN_ENDED, Vec::new(), true)).send().unwrap();
        let started = std::time::Instant::now();
        assert_eq!(
            super::text_blocking(r, 100 << 10),
            Err("the answer is longer than 100 KiB".to_string())
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        // A length over the limit is refused before the body
        let head = "HTTP/1.1 200 OK\r\nContent-Length: 4294967296\r\nConnection: close\r\n\r\n";
        let r = client.get(serve(head, Vec::new(), false)).send().unwrap();
        assert_eq!(
            super::text_blocking(r, 1 << 20),
            Err("the answer is longer than 1024 KiB".to_string())
        );
    }
}
