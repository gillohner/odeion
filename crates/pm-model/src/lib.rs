//! Shared types for the Odeion node.
//!
//! This crate holds the vocabulary every other crate speaks: audio formats and
//! capabilities (§6.3 of the handoff), the signal-path trace (§6.1), the
//! in-memory audio block that flows from decoder to output, canonical music
//! identity (§8.2 as overridden by §12: MusicBrainz URLs, never a `music:`
//! scheme), the library entities, and the product's names ([`brand`]).
//!
//! It has no I/O and no async (apart from [`brand::apply_env_compat`], which
//! each program calls once at start); it is safe to depend on from every layer,
//! including the client core over FFI.

pub mod audio;
pub mod block;
pub mod brand;
pub mod ids;
pub mod library;
pub mod net;
pub mod path;
pub mod text;

pub use audio::{
    AudioFormat, DsdSupport, OutputCaps, QualityCeiling, SampleKind, Volume, VolumeKind, VolumeLevel,
    ZoneVolume,
};
pub use block::{AudioBlock, Samples};
pub use ids::{Isrc, Mbid, MusicEntity, MusicUri, Service, ServiceLink, ServiceLinkKind, Upc};
pub use library::{Album, Artist, AudioFile, Confidence, Track, TrackId};
pub use path::{PathStage, Quality, SignalPath};

/// Per-source playback & presentation metadata used to pick the winning cover, album, badge, and
/// `Sources` list in the person's play order (`ADR 0015`).
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct SourceMeta {
    pub service: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub label: String,
    pub mode: String,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
}

/// Pick the first available source according to `order`, falling back to the first available source.
pub fn pick_winner(sources: &[SourceMeta], order: &[String]) -> Option<usize> {
    for svc in order {
        if let Some(idx) = sources.iter().position(|s| s.available && &s.service == svc) {
            return Some(idx);
        }
    }
    sources.iter().position(|s| s.available)
}
