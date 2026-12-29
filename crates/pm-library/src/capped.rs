//! Size-bounded reads for external JSON/text metadata responses (MusicBrainz, AcoustID).

/// Maximum JSON/text answer read before aborting so an upstream response cannot exhaust memory.
pub(crate) const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;
/// Maximum non-2xx error body read for diagnostics.
pub(crate) const MAX_ERROR_BYTES: usize = 64 * 1024;

pub(crate) async fn bytes(mut resp: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    if resp.content_length().is_some_and(|n| n > max as u64) {
        return Err(format!("answer over {max} bytes"));
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.without_url().to_string())? {
        if chunk.len() > max.saturating_sub(out.len()) {
            return Err(format!("answer over {max} bytes"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub(crate) async fn text(resp: reqwest::Response, max: usize) -> Result<String, String> {
    let raw = bytes(resp, max).await?;
    Ok(String::from_utf8_lossy(&raw).into_owned())
}

pub(crate) async fn json<T: serde::de::DeserializeOwned>(
    resp: reqwest::Response,
    max: usize,
) -> Result<T, String> {
    let raw = bytes(resp, max).await?;
    serde_json::from_slice(&raw).map_err(|e| e.to_string())
}
