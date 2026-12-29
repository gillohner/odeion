//! The music library: what is on disk, what it is, and how it maps to
//! canonical identity (handoff §5.1 `pm-library`, milestone M1).
//!
//! * [`db`]: the SQLite catalogue (`Library`).
//! * [`tags`]: container probing and tag reading for FLAC, ALAC/M4A, WAV,
//!   AIFF, DSF and DFF.
//! * [`scan`]: the folder scanner that keeps the catalogue in sync.
//! * [`canonical`]: from tags to a [`pm_model::MusicUri`] with a
//!   [`pm_model::Confidence`].
//! * [`musicbrainz`] (feature `musicbrainz`, default): the MusicBrainz web
//!   service client used for resolution.
//!
//! Everything in [`db`] and [`scan`] is synchronous; the node wraps calls in
//! `spawn_blocking`.

pub mod album_fit;
pub mod auto_settle;
pub mod canonical;
#[cfg(feature = "musicbrainz")]
mod capped;
pub mod credits;
pub mod db;
pub mod dsd;
pub mod error;
pub mod identify;
pub mod image;
pub mod import;
pub mod lyrics;
pub mod matching;
#[cfg(feature = "musicbrainz")]
pub mod musicbrainz;
pub mod posts;
pub mod roon;
pub mod same_song;
pub mod scan;
pub mod suggested_tags;
pub mod tags;
pub mod tagwrite;

pub use canonical::{assign, Resolver};
pub use db::{is_homeserver_copy, Song, TrackVersion};
pub use db::{
    AlbumArt, AlbumFormat, ArtistSummary, BackupCounts, BookmarkRow, Focus, GenreSummary, IdentifiedBy,
    IdentityCounts, PlayEntry, PlayedTrack, SuggestionRow, TagRow, UNKNOWN_ARTIST_ID,
};
pub use db::{
    AlbumEdit, AutoSettle, ConfirmChoice, ConfirmReport, FileNames, Library, LibraryLock, LibraryStats,
    Rematch, StaleChoice, TrackOverride,
};
pub use error::{LibraryError, Result};
pub use image::{file_image_type, image_extension, image_type};
pub use import::{ImportFormat, ImportedList, ImportedTrack};
pub use lyrics::LyricLine;
pub use posts::MusicPostRow;
pub use scan::{ScanReport, Scanner};
pub use tags::{probe_and_read, FileProbe, Picture, TagSet};
