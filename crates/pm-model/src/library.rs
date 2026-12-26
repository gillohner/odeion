//! Library entities: what a scanned file is and what we know about it.

use crate::audio::AudioFormat;
use crate::ids::{Isrc, Mbid, MusicUri, Upc};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Database row id for a track.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TrackId(pub i64);

/// How sure we are that a track is the recording its canonical URI names
/// (handoff §8.2: "store confidence; never publish below a threshold").
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum Confidence {
    /// The file's tags carry the MBID.
    TaggedMbid,
    /// The file's tags carry an ISRC that resolved to one recording.
    TaggedIsrc,
    /// An AcoustID fingerprint match with this score (0–1): one recording
    /// at or above [`Confidence::FINGERPRINT_ACCEPT`].
    Fingerprint { score: f32 },
    /// A fingerprint match disambiguated by the folder as a release (track
    /// count, position and duration fit one MusicBrainz release).
    #[serde(rename = "fingerprint+release")]
    FingerprintRelease { score: f32 },
    /// The file's folder fits one MusicBrainz release (album, artist, and each file's position,
    /// length and title), with this score (0–1) for how well the folder covers it.
    AlbumFit { score: f32 },
    /// The owner confirmed a suggestion.
    ConfirmedByUser,
    /// A search by the file's tags found its song exactly (title and version, artist, length
    /// within 3 s), on one or several MusicBrainz recordings, the most logical one taken from the
    /// releases (owner, 2026-11-04). With this score (0–1).
    TagMatch { score: f32 },
    /// Settled without review from the evidence a run stored for an unsure song (the audio
    /// fingerprint unanimous on the song, or the file's own tags agreeing with it, or the folder's
    /// release): used in the node like the others, but its IDs are not written into the file
    /// until the owner confirms it. With this score (0–1).
    Auto { score: f32 },
    /// Artist / title / duration match with this score (0–1). A suggestion
    /// only: never canonical, never published (identify brief).
    Fuzzy { score: f32 },
}

impl Confidence {
    /// Below this, a canonical URI is kept locally but never published.
    pub const PUBLISH_THRESHOLD: f32 = 0.85;
    /// AcoustID results at or above this score count as a match.
    pub const FINGERPRINT_ACCEPT: f32 = 0.9;

    pub fn score(&self) -> f32 {
        match self {
            Confidence::TaggedMbid | Confidence::ConfirmedByUser => 1.0,
            Confidence::TaggedIsrc => 0.95,
            Confidence::Fingerprint { score }
            | Confidence::FingerprintRelease { score }
            | Confidence::AlbumFit { score }
            | Confidence::TagMatch { score }
            | Confidence::Auto { score }
            | Confidence::Fuzzy { score } => *score,
        }
    }

    /// Whether this identity may be used for social data (tags, playlists,
    /// activity, reviews) and Pinakes lookups: everything but a fuzzy
    /// suggestion, at or above the publish threshold.
    pub fn publishable(&self) -> bool {
        !matches!(self, Confidence::Fuzzy { .. }) && self.score() >= Self::PUBLISH_THRESHOLD
    }

    /// The identify brief's name for this level: `tagged_mbid`,
    /// `tagged_isrc`, `fingerprint`, `fingerprint+release`, `album_fit`,
    /// `confirmed_by_user`, `tag_match`, `auto`, `suggested`.
    pub fn label(&self) -> &'static str {
        match self {
            Confidence::TaggedMbid => "tagged_mbid",
            Confidence::TaggedIsrc => "tagged_isrc",
            Confidence::Fingerprint { .. } => "fingerprint",
            Confidence::FingerprintRelease { .. } => "fingerprint+release",
            Confidence::AlbumFit { .. } => "album_fit",
            Confidence::ConfirmedByUser => "confirmed_by_user",
            Confidence::TagMatch { .. } => "tag_match",
            Confidence::Auto { .. } => "auto",
            Confidence::Fuzzy { .. } => "suggested",
        }
    }
}

/// A file on disk (or on a mounted share) that the scanner found.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AudioFile {
    pub path: PathBuf,
    pub size_bytes: u64,
    /// Modification time as Unix seconds; the scanner's change detector.
    pub mtime_unix: i64,
    /// Container/codec as the decoder reports it: `flac`, `alac`, `wav`,
    /// `aiff`, `dsf`, `dff`.
    pub container: String,
    pub format: AudioFormat,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Artist {
    pub id: Option<i64>,
    pub name: String,
    pub mbid: Option<Mbid>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Album {
    pub id: Option<i64>,
    pub title: String,
    pub album_artist: Option<String>,
    pub release_mbid: Option<Mbid>,
    pub release_group_mbid: Option<Mbid>,
    pub year: Option<i32>,
    pub upc: Option<Upc>,
    pub total_discs: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Track {
    pub id: Option<TrackId>,
    pub title: String,
    pub artists: Vec<Artist>,
    pub album: Option<Album>,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    pub duration_ms: Option<u64>,
    pub file: AudioFile,
    pub recording_mbid: Option<Mbid>,
    pub isrc: Option<Isrc>,
    pub acoustid: Option<String>,
    /// Resolved canonical URI and how sure we are of it.
    pub canonical: Option<(MusicUri, Confidence)>,
    pub replaygain_track_gain_db: Option<f32>,
    pub replaygain_album_gain_db: Option<f32>,
    /// Genres from the file's tags, as written (several when the tag lists several).
    #[serde(default)]
    pub genres: Vec<String>,
}

impl Track {
    /// The URI to publish, if any: canonical and above the threshold.
    pub fn publishable_uri(&self) -> Option<&MusicUri> {
        self.canonical
            .as_ref()
            .filter(|(_, c)| c.publishable())
            .map(|(u, _)| u)
    }

    /// The MusicBrainz recording this song is: the one in the file's tags, else the one
    /// identification is sure of ([`Self::publishable_uri`]). Never a suggestion.
    pub fn recording(&self) -> Option<Mbid> {
        self.recording_mbid.or(match self.publishable_uri() {
            Some(MusicUri::Recording { mbid }) => Some(*mbid),
            _ => None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confidence_threshold() {
        assert!(Confidence::TaggedMbid.publishable());
        assert!(Confidence::TaggedIsrc.publishable());
        assert!(Confidence::Fingerprint { score: 0.9 }.publishable());
        assert!(!Confidence::Fuzzy { score: 0.6 }.publishable());
    }

    #[test]
    fn a_songs_recording_is_its_tagged_one_then_the_identified_one_never_a_guess() {
        let id = |n: u8| Mbid::parse(&format!("50000000-0000-4000-8000-00000000000{n}")).unwrap();
        let song = |tagged: Option<Mbid>, found: Option<(MusicUri, Confidence)>| {
            Track {
                id: None,
                title: "Song".into(),
                artists: Vec::new(),
                album: None,
                track_no: None,
                disc_no: None,
                duration_ms: None,
                file: AudioFile {
                    path: "/m/song.flac".into(),
                    size_bytes: 0,
                    mtime_unix: 0,
                    container: "flac".into(),
                    format: AudioFormat::pcm(44_100, 16, 2),
                    duration_ms: None,
                },
                recording_mbid: tagged,
                isrc: None,
                acoustid: None,
                canonical: found,
                replaygain_track_gain_db: None,
                replaygain_album_gain_db: None,
                genres: Vec::new(),
            }
            .recording()
        };
        let found = |c| Some((MusicUri::Recording { mbid: id(2) }, c));
        assert_eq!(song(None, None), None);
        assert_eq!(song(Some(id(1)), found(Confidence::ConfirmedByUser)), Some(id(1)));
        assert_eq!(
            song(None, found(Confidence::Fingerprint { score: 0.9 })),
            Some(id(2))
        );
        assert_eq!(song(None, found(Confidence::Auto { score: 0.8 })), None);
        assert_eq!(song(None, found(Confidence::Fuzzy { score: 0.99 })), None);
        let isrc = Isrc::parse("GBXYZ2200001").unwrap();
        assert_eq!(
            song(None, Some((MusicUri::Isrc { isrc }, Confidence::TaggedIsrc))),
            None
        );
    }
}
