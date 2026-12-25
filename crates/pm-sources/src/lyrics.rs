//! Lyrics lookup interface shared by the node (`pm-api`) and phone mode (`pm-offline`),
//! with LRCLIB (`crate::lrclib`) as the first source and a clean boundary for future sources.

use std::future::Future;
use std::pin::Pin;

/// How long found lyrics and instrumental answers are kept on disk (30 days).
pub const KEEP_FOUND_SECS: i64 = 30 * 86_400;

/// How long a "not found" answer is kept before asking again (1 day).
pub const KEEP_NONE_SECS: i64 = 86_400;

/// Metadata sent when looking up a song's lyrics. Nothing else goes out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Query<'a> {
    pub title: &'a str,
    pub artist: &'a str,
    pub album: Option<&'a str>,
    pub duration_ms: Option<u64>,
}

/// Lyrics text from a source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundLyrics {
    pub source: &'static str,
    pub text: String,
    pub synced: bool,
}

/// Result of a completed lyrics lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Found(FoundLyrics),
    Instrumental { source: &'static str },
    NotFound,
}

/// Transient lookup failure: never cached as "not found".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LookupError {
    RateLimited,
    Upstream(String),
}

impl std::fmt::Display for LookupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RateLimited => f.write_str("Lyrics service is busy; try again in a minute."),
            Self::Upstream(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for LookupError {}

/// A lyrics provider (LRCLIB today; future sources implement this trait).
pub trait LyricsSource: Send + Sync {
    fn id(&self) -> &'static str;

    fn lookup<'a>(
        &'a self,
        query: &'a Query<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<Outcome, LookupError>> + Send + 'a>>;
}

/// Polite User-Agent for phone mode (names the app, never any personal contact).
pub fn phone_user_agent() -> String {
    format!(
        "Odeion/{} (https://github.com/gillohner/odeion)",
        env!("CARGO_PKG_VERSION")
    )
}

/// Normalized cache key for `(artist, title, duration_s)`.
pub fn cache_key(title: &str, artist: &str, duration_s: u64) -> String {
    let n = |x: &str| x.trim().to_lowercase();
    format!("lyrics.lrclib.{}|{}|{}", n(artist), n(title), duration_s)
}

/// Query sources in order, stopping at the first `Found`, `Instrumental`, or error.
pub async fn lookup_in_order(
    sources: &[&dyn LyricsSource],
    query: &Query<'_>,
) -> Result<Outcome, LookupError> {
    for src in sources {
        match src.lookup(query).await? {
            Outcome::NotFound => continue,
            outcome => return Ok(outcome),
        }
    }
    Ok(Outcome::NotFound)
}
