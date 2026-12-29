//! Bounded reads for HTTP responses: refuse early on a huge `Content-Length` and stop as soon
//! as more than `max` bytes arrive so an upstream answer never fills memory.

use std::time::Duration;

pub(crate) enum ReadError {
    TooLarge { max: usize },
    Read(reqwest::Error),
}

pub(crate) enum StallError {
    TooLarge { max: usize },
    Read(reqwest::Error),
    Timeout,
}

impl From<ReadError> for StallError {
    fn from(e: ReadError) -> Self {
        match e {
            ReadError::TooLarge { max } => Self::TooLarge { max },
            ReadError::Read(err) => Self::Read(err),
        }
    }
}

/// Read a response body up to `max` bytes.
pub(crate) async fn bytes(resp: reqwest::Response, max: usize) -> Result<Vec<u8>, ReadError> {
    read_bytes(resp, max, None).await.map_err(|e| match e {
        StallError::TooLarge { max } => ReadError::TooLarge { max },
        StallError::Read(err) => ReadError::Read(err),
        // `read_bytes` only produces `Timeout` when `stall` is `Some`.
        StallError::Timeout => ReadError::TooLarge { max },
    })
}

/// Read a response body up to `max` bytes as UTF-8 text (lossy on invalid sequences, matching
/// `reqwest::Response::text`).
pub(crate) async fn text(resp: reqwest::Response, max: usize) -> Result<String, ReadError> {
    let raw = bytes(resp, max).await?;
    Ok(String::from_utf8_lossy(&raw).into_owned())
}

/// Read a response body up to `max` bytes, returning [`StallError::Timeout`] if any chunk takes
/// longer than `stall`.
pub(crate) async fn bytes_with_stall(
    resp: reqwest::Response,
    max: usize,
    stall: Duration,
) -> Result<Vec<u8>, StallError> {
    read_bytes(resp, max, Some(stall)).await
}

async fn read_bytes(
    mut resp: reqwest::Response,
    max: usize,
    stall: Option<Duration>,
) -> Result<Vec<u8>, StallError> {
    if resp.content_length().is_some_and(|n| n > max as u64) {
        return Err(StallError::TooLarge { max });
    }
    let mut out = Vec::new();
    loop {
        let next = match stall {
            Some(limit) => tokio::time::timeout(limit, resp.chunk())
                .await
                .map_err(|_| StallError::Timeout)?,
            None => resp.chunk().await,
        };
        let Some(chunk) = next.map_err(|e| StallError::Read(e.without_url()))? else {
            return Ok(out);
        };
        if chunk.len() > max.saturating_sub(out.len()) {
            return Err(StallError::TooLarge { max });
        }
        out.extend_from_slice(&chunk);
    }
}
