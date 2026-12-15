//! A person's own music on a service, read live: the songs, albums and artists they saved there
//! and their playlists (shown as Collections), one page at a time. The node and the phone answer
//! `GET /v1/sources/{tidal|qobuz}/library/{kind}` with the same [`Page`], so one Library page
//! works in both.

use crate::types::SourceHit;
use serde::{Deserialize, Serialize};

/// What part of the person's music on the service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Tracks,
    Albums,
    Artists,
    Playlists,
}

impl Kind {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "tracks" => Some(Self::Tracks),
            "albums" => Some(Self::Albums),
            "artists" => Some(Self::Artists),
            "playlists" => Some(Self::Playlists),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tracks => "tracks",
            Self::Albums => "albums",
            Self::Artists => "artists",
            Self::Playlists => "playlists",
        }
    }
}

/// How many items one page holds at most.
pub const PAGE: u32 = 50;

/// The furthest a page may start (a paging loop never runs away).
pub const MAX_OFFSET: u32 = 10_000;

/// One page of the person's music on a service, newest saved first.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Page {
    pub source: String,
    pub kind: String,
    pub items: Vec<SourceHit>,
    /// How many there are in all, when the service says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// The offset of the next page, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<u32>,
}

/// The offset of the page after one at `offset` that gave `got` items of `total`.
pub fn next_offset(offset: u32, got: usize, limit: u32, total: Option<u64>) -> Option<u32> {
    let end = offset.saturating_add(got as u32);
    let more = match total {
        Some(t) => u64::from(end) < t,
        None => got as u32 >= limit,
    };
    (more && got > 0 && end <= MAX_OFFSET).then_some(end)
}

/// The page bounds asked for: `limit` within 1..=[`PAGE`], `offset` at most [`MAX_OFFSET`].
pub fn bounds(offset: Option<u32>, limit: Option<u32>) -> (u32, u32) {
    (
        offset.unwrap_or(0).min(MAX_OFFSET),
        limit.unwrap_or(PAGE).clamp(1, PAGE),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_end_where_the_service_says() {
        assert_eq!(next_offset(0, 50, 50, Some(120)), Some(50));
        assert_eq!(next_offset(100, 20, 50, Some(120)), None);
        assert_eq!(next_offset(0, 50, 50, None), Some(50));
        assert_eq!(next_offset(0, 10, 50, None), None);
        assert_eq!(next_offset(0, 0, 50, Some(99)), None, "an empty page ends it");
        assert_eq!(next_offset(MAX_OFFSET, 50, 50, Some(1 << 30)), None);
        assert_eq!(bounds(Some(1 << 30), Some(0)), (MAX_OFFSET, 1));
        assert_eq!(bounds(None, Some(500)), (0, PAGE));
        assert_eq!(Kind::parse("albums"), Some(Kind::Albums));
        assert_eq!(Kind::parse("../x"), None);
    }
}
