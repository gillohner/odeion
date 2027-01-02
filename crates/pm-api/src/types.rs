//! Request and response bodies of `/v1`. Plain serde types so a client crate
//! can reuse them without pulling in the server.

use pm_library::ArtistSummary;
use pm_model::{Album, Track, Volume};
use pm_pubky::{ActivitySource, Playlist};
use pm_zones::{OutputId, QueueItem, Repeat, ZoneEvent, ZoneId, ZoneState};
use serde::{Deserialize, Serialize};

// The providers' answers (TIDAL, Qobuz and the rest) live with the shared provider code.
pub use pm_sources::types::*;

pub const API_VERSION: &str = "v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Info {
    /// Stable node id (also announced over mDNS and SSDP).
    #[serde(default)]
    pub id: String,
    /// The node's iroh key when remote access is on (ADR 0013).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    pub name: String,
    pub version: String,
    pub api: String,
    pub library: pm_library::LibraryStats,
    pub zones: usize,
    pub outputs: usize,
    /// A library scan is running right now.
    #[serde(default)]
    pub scanning: bool,
    /// What the last scan did, and the files it could not read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_scan: Option<LastScan>,
    /// Whether this node supports `POST /v1/collections/{id}/items/restore` for collection Undo.
    #[serde(default)]
    pub collection_undo: bool,
    /// Whether this node keeps a cleared zone queue briefly so Undo can restore it atomically.
    #[serde(default)]
    pub queue_undo: bool,
    /// Whether this node supports `POST /v1/playlists/{id}/local/remove` for batch removal of node-only songs.
    #[serde(default)]
    pub local_batch_remove: bool,
}

/// The last library scan, for "your library is up to date" and the files it skipped.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct LastScan {
    pub finished_at: i64,
    pub added: u64,
    pub updated: u64,
    pub removed: u64,
    /// Every file it could not read, counted.
    pub error_count: usize,
    /// The first ones, `[path, why]`.
    pub errors: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CreateZone {
    pub name: String,
    /// Output id from `GET /v1/outputs`.
    #[serde(default)]
    pub output: Option<String>,
    /// Two or more output ids to play as one group (the first is the leader).
    #[serde(default)]
    pub outputs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum QueueAt {
    #[default]
    End,
    Next,
}

/// Items to enqueue: library tracks by id, or raw URIs (local paths,
/// `file://`, later stream URLs). Either list may be empty.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Enqueue {
    #[serde(default)]
    pub track_ids: Vec<i64>,
    #[serde(default)]
    pub items: Vec<QueueItem>,
    #[serde(default)]
    pub at: QueueAt,
    /// Clear the queue first.
    #[serde(default)]
    pub replace: bool,
    /// Start playing (from the first enqueued item when `replace`).
    #[serde(default)]
    pub play: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Enqueued {
    pub ids: Vec<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum TransportAction {
    Play {
        /// Queue index to start from; omitted = resume or current.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<usize>,
    },
    Pause,
    Toggle,
    Stop,
    Next,
    Previous,
    Seek {
        position_ms: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetVolume {
    pub volume: Volume,
}

/// Move playback from one zone to another (Roon's "Transfer"): the queue,
/// current item and position, repeat and radio go with it; the source stops
/// and empties.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferRequest {
    /// Target zone id.
    pub to: String,
}

/// `POST /v1/zones/{id}/load`: the queue of a player the node does not run (This browser) moves
/// into the zone, which stops and empties first; `index` plays from `position_ms`, paused when
/// the player was paused (`transport`), and nothing starts when it was stopped.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoadRequest {
    pub items: Vec<QueueItem>,
    /// The item that was playing or paused, if any.
    #[serde(default)]
    pub index: Option<usize>,
    #[serde(default)]
    pub position_ms: u64,
    /// `playing`, `paused` or `stopped` (the default).
    #[serde(default)]
    pub transport: pm_zones::Transport,
    #[serde(default)]
    pub repeat: pm_zones::Repeat,
    /// Shuffle mode on: `index`'s item plays first, every other item shuffled after it.
    #[serde(default)]
    pub shuffle: bool,
    #[serde(default)]
    pub radio: bool,
}

/// Sleep timer: pause the zone after `seconds`; `null` cancels.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SetSleep {
    #[serde(default)]
    pub seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SleepView {
    /// Unix milliseconds when the zone pauses; absent when no timer is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ends_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetRadio {
    pub on: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetRepeat {
    pub repeat: Repeat,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetShuffle {
    pub shuffle: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MoveItem {
    pub to_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Page {
    pub after: Option<i64>,
    pub limit: Option<u32>,
    /// Albums only: keep albums with a file of this quality (`hi_res`,
    /// `dsd`, `cd`, `lossless`, `lossy`).
    #[serde(default)]
    pub focus: Option<pm_library::Focus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchQuery {
    /// `sources=0` keeps the search to the library.
    #[serde(default)]
    pub sources: Option<u8>,
    pub q: String,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tracks {
    pub tracks: Vec<Track>,
    /// Songs with several copies (an album's or an artist's songs): every copy by the shown
    /// track's id, the default first. Songs with one copy are not in it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub versions: std::collections::BTreeMap<i64, Vec<pm_library::TrackVersion>>,
}

impl Tracks {
    /// Plain tracks, no copies to list.
    pub fn plain(tracks: Vec<Track>) -> Self {
        Self {
            tracks,
            versions: Default::default(),
        }
    }

    /// One row per song, with the copies of songs that have several.
    pub fn songs(songs: Vec<pm_library::Song>) -> Self {
        let mut versions = std::collections::BTreeMap::new();
        let tracks = songs
            .into_iter()
            .map(|s| {
                if let (false, Some(id)) = (s.versions.is_empty(), s.track.id) {
                    versions.insert(id.0, s.versions);
                }
                s.track
            })
            .collect();
        Self { tracks, versions }
    }
}

/// Everything a query matched: tracks by full text, albums by title,
/// artists and genres by name.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SearchResults {
    pub tracks: Vec<Track>,
    #[serde(default)]
    pub albums: Vec<Album>,
    #[serde(default)]
    pub artists: Vec<ArtistSummary>,
    #[serde(default)]
    pub genres: Vec<pm_library::GenreSummary>,
    /// Hits from streaming services that take part in search (TIDAL when configured).
    #[serde(default)]
    pub sources: Vec<SourceResults>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Limit {
    pub limit: Option<u32>,
}

/// A play reported by a client that plays by itself (a browser or the native app's local zone).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RecordPlay {
    #[serde(default)]
    pub track_id: Option<i64>,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub zone: Option<String>,
    /// When it was played (Unix seconds), for plays made offline and sent later; now when absent.
    /// A play sent twice (same track, zone and time) is recorded once.
    #[serde(default)]
    pub played_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct History {
    pub plays: Vec<pm_library::PlayEntry>,
}

/// An item by canonical URL or by library id (one of them): what a bookmark, a tag or a review
/// targets.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ItemRef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<i64>,
    /// When the change was made (Unix seconds), for a change a device made offline and sends
    /// later (`PUT`/`DELETE /v1/favourites`): a clear older than the node's heart is skipped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    /// Keep a supplied service `uri` verbatim instead of resolving it to MusicBrainz or ISRC
    /// (used by Undo when restoring a removed bookmark as it was stored).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub verbatim: bool,
}

impl ItemRef {
    pub fn uri(uri: impl Into<String>) -> Self {
        Self {
            uri: Some(uri.into()),
            ..Default::default()
        }
    }
    pub fn track(id: i64) -> Self {
        Self {
            track_id: Some(id),
            ..Default::default()
        }
    }
    pub fn album(id: i64) -> Self {
        Self {
            album_id: Some(id),
            ..Default::default()
        }
    }
    pub fn artist(id: i64) -> Self {
        Self {
            artist_id: Some(id),
            ..Default::default()
        }
    }
}

/// Bookmarks joined to the library; `other` are canonical URLs the library
/// has no object for (bookmarked elsewhere, or not scanned here).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Bookmarks {
    pub tracks: Vec<Track>,
    pub albums: Vec<Album>,
    pub artists: Vec<ArtistSummary>,
    #[serde(default)]
    pub other: Vec<String>,
    /// Bookmarked public Pubky posts (`pubky://…/posts/<id>`): other people's collections, say.
    #[serde(default)]
    pub posts: Vec<String>,
    /// Every bookmarked canonical URL, for quick "is this bookmarked" checks.
    #[serde(default)]
    pub uris: Vec<String>,
    /// Merged groups in `other`: maps each representative URL to all underlying bookmarked URIs
    /// sharing its exact song identity.
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub groups: std::collections::HashMap<String, Vec<String>>,
    /// `true` while link ISRCs or MusicBrainz recordings are still being fetched in the background.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub identity_pending: bool,
    /// A listener's: where their own homeserver stands (personal.rs). The owner's have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homeserver: Option<PersonalState>,
}

/// Where a listener's own homeserver stands for the node (personal.rs).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PersonalState {
    /// The node holds their grant.
    pub connected: bool,
    /// Their homeserver refused it (revoked in Ring): approve the node again.
    #[serde(default)]
    pub lost: bool,
    /// Changes the node keeps until their homeserver answers.
    #[serde(default)]
    pub pending: usize,
    /// It didn't answer just now: this is the node's copy.
    #[serde(default)]
    pub stale: bool,
    /// Connected grant is from an earlier build and lacks newer optional capabilities.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub older_grant: bool,
}

/// A tag on a canonical URL or a library object (one target field), with its label.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct TagRef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "de_opt_flag"
    )]
    pub include_pending: Option<bool>,
}

fn de_opt_flag<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Flag {
        Bool(bool),
        Str(String),
    }
    Ok(match Option::<Flag>::deserialize(d)? {
        None => None,
        Some(Flag::Bool(b)) => Some(b),
        Some(Flag::Str(s)) => match s.trim().to_ascii_lowercase().as_str() {
            "" => None,
            "1" | "true" | "yes" => Some(true),
            "0" | "false" | "no" => Some(false),
            other => {
                return Err(serde::de::Error::custom(format!(
                    "expected bool or 0/1, got {other}"
                )))
            }
        },
    })
}

/// `POST /v1/tags/bulk`: one label on every track in scope.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BulkTag {
    pub label: String,
    /// Scope: one album, one artist, or the whole library when both are absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BulkTagged {
    pub label: String,
    /// Tracks that now carry the tag (new ones; already-tagged ones count under `already`).
    pub tagged: u64,
    pub already: u64,
    /// Tracks without a publishable identity (no MusicBrainz id or ISRC); Pinakes cannot match them.
    pub skipped_no_identity: u64,
    /// A listener's: how many of `tagged` their homeserver doesn't have yet (the node goes on by
    /// itself).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub waiting: u64,
    /// The owner's: songs not matched yet; their tag waits and is published once they are.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub waiting_match: u64,
    /// A listener's: songs whose tag their homeserver refused.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub refused: u64,
}

fn is_zero_u64(n: &u64) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TagEntry {
    pub uri: String,
    pub label: String,
    /// Microseconds.
    pub created_at: i64,
    /// Pushed to the homeserver.
    pub synced: bool,
    /// On a song not matched yet: published the moment it is.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
    /// On a post in Following that isn't a known collection: bulk Remove/Rename/Merge leave it untouched.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stays: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Tags {
    /// The canonical URL the list is for; `None` for "all of mine".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    pub tags: Vec<TagEntry>,
    /// The item has no identity yet (an album or artist without a MusicBrainz id): it can't
    /// take tags until it is matched. An unmatched song still takes tags that wait for a match.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_match: bool,
    /// A listener's: where their own homeserver stands (personal_tags.rs). The owner's has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homeserver: Option<PersonalState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TagChanged {
    pub uri: String,
    pub label: String,
    pub tagged: bool,
    /// Removed everywhere (`DELETE /v1/tags?label=…`): how many items lost the tag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed: Option<usize>,
    /// Removed everywhere: how many items kept the tag (public posts not confirmed as collections).
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub kept: usize,
}

/// `POST /v1/tags/tracks`: one label on the songs picked.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TrackTag {
    pub label: String,
    pub track_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TagRename {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TagMerge {
    pub sources: Vec<String>,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TagEditReport {
    pub to: String,
    pub updated: usize,
    pub added: usize,
    pub removed: usize,
    /// A listener's: old tags still on their homeserver until it has the new ones (the node goes
    /// on by itself).
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub waiting: usize,
    /// A listener's: old tags that stay, because their homeserver refused the new ones.
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub kept: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct TagSuggestion {
    pub label: String,
    /// `"mine"`, `"following"`, `"network"`, `"suggested:..."`, or `"genre"`.
    pub origin: String,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub by: Vec<String>,
}

fn is_zero_usize(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TagSuggestions {
    #[serde(default)]
    pub ranked: Vec<TagSuggestion>,
    pub mine: Vec<TagSuggestion>,
    pub following: Vec<TagSuggestion>,
    #[serde(default)]
    pub network: Vec<TagSuggestion>,
    #[serde(default)]
    pub suggested: Vec<TagSuggestion>,
    pub genres: Vec<TagSuggestion>,
}

/// A review target (one of the id fields) with the rating and/or text to store.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ReviewRef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rating: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReviewEntry {
    /// The post id (timestamp id).
    pub id: String,
    pub uri: String,
    pub rating: Option<u8>,
    pub text: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub synced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Reviews {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    pub reviews: Vec<ReviewEntry>,
    /// The item has no identity yet: it can't be reviewed until it is matched.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_match: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookmarkChanged {
    pub uri: String,
    pub bookmarked: bool,
    /// The same as `bookmarked`, for clients of the deprecated `/v1/favourites`.
    #[serde(default)]
    pub favourite: bool,
    /// A listener's change their homeserver didn't take yet: the node keeps it until it answers.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
}

impl BookmarkChanged {
    pub fn new(uri: String, bookmarked: bool) -> Self {
        Self {
            uri,
            bookmarked,
            favourite: bookmarked,
            pending: false,
        }
    }
}

/// Mixed Home `Recently played` entry (library album, library track, or URI-only streaming track).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentlyPlayedItem {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playable: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// What the Home screen shows: the Roon-style landing page.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomePage {
    #[serde(default)]
    pub bookmarked_albums: Vec<Album>,
    /// The same as `bookmarked_albums`, for one release (deprecated name).
    #[serde(default)]
    pub favourite_albums: Vec<Album>,
    pub recently_added: Vec<Album>,
    pub recently_played: Vec<Album>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recently_played_items: Option<Vec<RecentlyPlayedItem>>,
    pub most_played_albums: Vec<Album>,
    pub most_played: Vec<pm_library::PlayedTrack>,
    pub history: Vec<pm_library::PlayEntry>,
    pub stats: pm_library::LibraryStats,
    /// Bookmarked songs not played for two months (or never), the longest-unplayed first.
    #[serde(default)]
    pub forgotten: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanRequest {
    /// Folders to scan; the configured ones when empty.
    #[serde(default)]
    pub folders: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanStarted {
    pub folders: Vec<String>,
}

/// Runtime-changeable node settings.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NodeSettingsView {
    /// Contact (email or URL) sent in outbound User-Agent strings; required by Pinakes, MusicBrainz and friends.
    #[serde(default)]
    pub contact: String,
    /// Pinakes/Nexus discovery is available.
    #[serde(default)]
    pub discovery: bool,
    /// The zone Subsonic clients drive through `jukeboxControl` (none = first by name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jukebox_zone: Option<String>,
    /// How fast copies to the homeserver go, in bytes per second; 0 = as fast as the line allows.
    #[serde(default)]
    pub copy_rate: u64,
    /// Show developer outputs (the Null output) in the zone lists; off unless switched on in
    /// About this node or `PM_DEV_OUTPUTS=1`.
    #[serde(default)]
    pub dev_outputs: bool,
    /// Match and show suggested tags from Pinakes (genres and public labels; off stops asking and hides them).
    #[serde(default)]
    pub suggested_tags: bool,
    /// Pinakes API base URL (without `/v1`).
    #[serde(default)]
    pub pinakes_base: String,
    /// Publish the files' genres as Pubky tags on matched songs (off by default; public).
    #[serde(default)]
    pub genre_tags: bool,
    /// A song page whose own source has only a preview plays the full track from another source.
    #[serde(default)]
    pub prefer_full: bool,
    /// The library folders from the config (`[library] folders`, `PM_FOLDERS` in Docker): scanned
    /// at every start, so they are removed there, not through the API.
    #[serde(default)]
    pub config_folders: Vec<String>,
    /// The owner hid Home's "Get started" card for everyone (`GET /v1/me/first-steps`).
    #[serde(default)]
    pub first_steps_hidden: bool,
    /// The node made its API token itself (`<data_dir>/api-token`), so the owner may replace it
    /// with `POST /v1/node/token`; false when the token is set in the config or there is none.
    #[serde(default)]
    pub token_replaceable: bool,
    /// When the node's API token was found in a saved queue's link, where everyone who may use
    /// the zone could read it (Unix seconds): make a new token. Cleared by `POST /v1/node/token`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_token_exposed_at: Option<i64>,
    /// Whose TIDAL, Qobuz and Spotify sign-ins listeners play with: `node`, `own` or `choice`.
    #[serde(default)]
    pub sources_policy: crate::accounts::SourcePolicy,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NodeSettingsUpdate {
    #[serde(default)]
    pub contact: Option<String>,
    /// Zone id for Subsonic jukebox control; an empty string clears the choice.
    #[serde(default)]
    pub jukebox_zone: Option<String>,
    /// Bytes per second for copies to the homeserver; 0 = full speed.
    #[serde(default)]
    pub copy_rate: Option<u64>,
    #[serde(default)]
    pub dev_outputs: Option<bool>,
    #[serde(default)]
    pub suggested_tags: Option<bool>,
    #[serde(default)]
    pub pinakes_base: Option<String>,
    #[serde(default)]
    pub genre_tags: Option<bool>,
    #[serde(default)]
    pub prefer_full: Option<bool>,
    /// Hide Home's "Get started" card for everyone (false shows it again).
    #[serde(default)]
    pub first_steps_hidden: Option<bool>,
    /// Whose sign-ins listeners play with (`node`, `own`, `choice`); every person's own sign-ins
    /// and the node's stay as they are whichever is chosen.
    #[serde(default)]
    pub sources_policy: Option<crate::accounts::SourcePolicy>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderRequest {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FoldersChanged {
    /// `[path, present]` for every library folder.
    pub folders: Vec<(String, bool)>,
    /// Those of them from the config (see [`NodeSettingsView::config_folders`]).
    #[serde(default)]
    pub config_folders: Vec<String>,
    /// A scan of the new folder started (false when one was already running).
    #[serde(default)]
    pub scan_started: bool,
    #[serde(default)]
    pub removed_files: u64,
    #[serde(default)]
    pub removed_tracks: u64,
    /// Files whose folder moved (`POST /v1/library/folders/move`).
    #[serde(default)]
    pub moved_files: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorBody {
    pub error: String,
}

/// What the WebSocket at `/v1/events` sends. The first message is a
/// `snapshot`; after that every zone state change and zone event.
// Zone states dominate this event's size; boxing them would only move the copy, and events
// are short-lived on a broadcast channel.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ApiEvent {
    Snapshot {
        zones: Vec<ZoneState>,
    },
    Zone {
        state: ZoneState,
    },
    ZoneEvent {
        zone: ZoneId,
        event: ZoneEvent,
    },
    ZoneRemoved {
        zone: ZoneId,
    },
    LibraryChanged,
    /// The files jobs changed (a state, or ~2 s of progress while one runs): the owner's only.
    Jobs {
        jobs: Box<JobsView>,
    },
    /// An output's `device` changed (a USB DAC plugged into or out of a phone): `GET /v1/outputs`
    /// again. The owner's only, like the outputs.
    OutputsChanged {
        output: OutputId,
    },
}

// ---- playlists (ADR 0006) ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub items: usize,
    pub created_at: i64,
    pub updated_at: i64,
    /// `private` or `public`.
    pub visibility: String,
    /// Pushed to the homeserver since the last edit.
    pub synced: bool,
    /// Made private here, while a public copy on the homeserver could not be removed yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub public_kept: bool,
    /// `true` when the queried song (`has_track_id` / `has_uri`) is already present in this collection.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub already_has: bool,
    /// Up to four distinct album covers of its songs in the library: the playlist's mosaic.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub covers: Vec<String>,
    /// `list`, `grid` or `visual`.
    #[serde(default = "list_layout")]
    pub layout: String,
    /// Every item is a song: a playlist. Otherwise a collection that also holds albums,
    /// artists or posts.
    #[serde(default)]
    pub tracks_only: bool,
}

fn list_layout() -> String {
    "list".into()
}

/// One item of a collection, with what the node knows about it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollectionEntry {
    pub index: usize,
    pub uri: String,
    /// `track`, `album`, `artist`, `post` or `link` (a web page: `GET /v1/cards` has its card).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<pm_pubky::ItemKind>,
    /// Microseconds.
    pub added_at: i64,
    /// The library song, for a song in the library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
    /// The library album, for an album in the library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<Album>,
    /// The library artist, for an artist in the library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<ArtistSummary>,
    /// For a post: its author and id (`/v1/shared/{user}/collections/{id}` opens a collection).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post: Option<PostRef>,
}

/// A public Pubky post an item points at.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PostRef {
    /// The author's key (z32).
    pub user: String,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistDetail {
    pub summary: PlaylistSummary,
    pub playlist: Playlist,
    /// One entry per item: the library track that matches its canonical URL, if any.
    pub tracks: Vec<Option<Track>>,
    /// One entry per item, of any kind (a collection's view).
    #[serde(default)]
    pub entries: Vec<CollectionEntry>,
    /// Library songs without a MusicBrainz id or ISRC yet, kept in this playlist on this node
    /// only (after the items; never synced). They join the playlist once identified.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub local_tracks: Vec<Track>,
    /// Opaque FNV-1a 64-bit hex hash of the ordered `local_tracks` ids, passed back unchanged
    /// as `list_hash` to `POST /v1/playlists/{id}/local/remove`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub local_list_hash: String,
    /// Count of newly submitted entries that already matched an item in this collection.
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub already_in: usize,
}

/// What a network scan found, to explain why a device is (not) an output.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DiscoveryReport {
    /// Every UPnP device that answered SSDP, renderer or not.
    pub upnp: Vec<DiscoveredUpnp>,
    /// Chromecast / Google Cast devices seen over mDNS.
    pub cast: Vec<DiscoveredCast>,
    /// The address devices would fetch audio from (`public_url`).
    pub public_url: String,
    /// The node's own route-facing address, as a hint for `public_url`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_address: Option<String>,
    /// Plain-language findings (no answers at all, public URL unusable, …).
    pub notes: Vec<String>,
    pub upnp_enabled: bool,
    pub cast_enabled: bool,
    /// Renderer addresses added by hand (`POST /v1/outputs/upnp`).
    #[serde(default)]
    pub saved_addresses: Vec<String>,
    /// Endpoint addresses registered (`POST /v1/outputs/endpoints`); never their keys.
    #[serde(default)]
    pub saved_endpoints: Vec<String>,
    /// Which node scanned (people run more than one).
    #[serde(default)]
    pub node: String,
}

/// `POST /v1/outputs/upnp`: a renderer by IP, `ip:port` or description URL.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AddRenderer {
    pub address: String,
}

/// The key the desktop app's player answers to (`Debug` hides it).
pub use pm_stream::Key as EndpointKey;

/// `POST /v1/outputs/endpoints`: the desktop app's player by `host:port`, with the key it made
/// when it started (it answers only a node that shows it). Never sent back by the node.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AddEndpoint {
    pub address: String,
    /// Empty only from an app older than protocol 2, which is refused with a reason.
    #[serde(default)]
    pub key: EndpointKey,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredUpnp {
    pub from: String,
    pub location: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub friendly_name: Option<String>,
    pub renderer: bool,
    /// Already an output of this node.
    pub output: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredCast {
    pub id: String,
    pub friendly_name: String,
    pub addr: String,
}

/// A release group MusicBrainz lists for one of the library's artists.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewRelease {
    pub artist_id: i64,
    pub artist: String,
    pub release_group_mbid: String,
    pub title: String,
    /// `YYYY-MM-DD` (MusicBrainz may give only a year or a month).
    pub first_release_date: String,
    /// `Album`, `EP` or `Single`.
    pub kind: String,
    pub url: String,
    /// The library album with this release group, when you already have it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_library: Option<Album>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NewReleasesPage {
    pub items: Vec<NewRelease>,
    /// Library artists with a MusicBrainz id (only those can be checked).
    pub artists_total: usize,
    pub artists_checked: usize,
    pub refreshing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refreshed_at: Option<i64>,
}

/// A track's lyrics, from its tags or a sidecar `.lrc` file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Lyrics {
    pub track_id: i64,
    /// `lrc` (sidecar file), `tag` (embedded) or `lrclib` (lrclib.net).
    pub source: String,
    /// True when the lines carry timestamps.
    pub synced: bool,
    pub text: String,
    pub lines: Vec<pm_library::LyricLine>,
}

/// Save a play queue as a playlist: either a zone's queue or an explicit
/// list of queue URIs (`track:<id>`, local paths, canonical music URLs).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PlaylistFromQueue {
    #[serde(default)]
    pub zone: Option<String>,
    #[serde(default)]
    pub uris: Vec<String>,
    /// Defaults to `Queue · <zone name>` or `Queue`.
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistFromQueueResult {
    pub playlist: PlaylistDetail,
    /// Labels of queue entries without a canonical identity (untagged files,
    /// radio streams); they are not in the playlist.
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CreatePlaylist {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub image: Option<String>,
    /// Music URLs (songs, albums, artists) or public Pubky post links.
    #[serde(default)]
    pub uris: Vec<String>,
    /// Library tracks; each must have a canonical identity.
    #[serde(default)]
    pub track_ids: Vec<i64>,
    /// Pins for `uris`, by position (ADR 0015); missing or `null` means Auto.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<Option<pm_pubky::ItemSource>>,
    /// `list` (the default), `grid` or `visual`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<String>,
    /// Public from the start (default private).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public: Option<bool>,
    /// For a duplicate: the public collection it copies (`pubky://…/posts/<id>`), kept in
    /// `ext.music.original`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original: Option<String>,
}

/// `?keep_source=true` on a provider playlist import pins every song to its track on that
/// provider; otherwise the songs follow the playlist's order (Auto).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ImportOptions {
    #[serde(default)]
    pub keep_source: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UpdatePlaylist {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub image: Option<String>,
    /// Replace the item list (order matters).
    #[serde(default)]
    pub uris: Option<Vec<String>>,
    /// `list`, `grid` or `visual`.
    #[serde(default)]
    pub layout: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AddPlaylistItems {
    #[serde(default)]
    pub uris: Vec<String>,
    #[serde(default)]
    pub track_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<Option<pm_pubky::ItemSource>>,
    /// Insert position; end when omitted.
    #[serde(default)]
    pub at: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RestorePlaylistItems {
    #[serde(default)]
    pub items: Vec<pm_pubky::collections_util::RestoreItemSpec>,
    #[serde(default)]
    pub local: Vec<pm_pubky::collections_util::RestoreLocalSpec>,
    #[serde(default)]
    pub op_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestorePlaylistResult {
    #[serde(flatten)]
    pub detail: PlaylistDetail,
    pub restored: usize,
    #[serde(default)]
    pub already_present: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed: Vec<pm_pubky::collections_util::RestoreFailureSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoveLocalSpec {
    pub index: usize,
    pub track_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RemoveLocalItems {
    #[serde(default)]
    pub items: Vec<RemoveLocalSpec>,
    #[serde(default)]
    pub list_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemovedLocalEntry {
    pub index: usize,
    pub track_id: i64,
    pub after_copies: usize,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoveLocalResult {
    #[serde(flatten)]
    pub detail: PlaylistDetail,
    pub removed: Vec<RemovedLocalEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayPlaylist {
    pub zone: String,
    /// Replace the zone's queue and start (default true); false appends.
    #[serde(default)]
    pub replace: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayedPlaylist {
    pub queued: usize,
    /// Items with no matching library track.
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SyncReport {
    pub pushed: usize,
    pub pulled: usize,
    pub deleted: usize,
    #[serde(default)]
    pub errors: Vec<String>,
    /// Things worth knowing that are not errors (playlists kept in the old format).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    /// Changes still waiting: a sync writes at most [`crate::sync::WRITES_PER_PASS`] at a time and
    /// the node carries on with the rest in the background.
    #[serde(default)]
    pub pending: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PubkyStatus {
    /// Signed-in user's raw z32 key, when the node has a session.
    pub user: Option<String>,
    pub unsynced: usize,
    /// The session must be approved again in Pubky Ring (it lacks folders the node uses, or the
    /// homeserver refused one).
    #[serde(default)]
    pub needs_resign: bool,
    /// The folders the session lacks (`/pub/social/v1/:rw`, …).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<String>,
    /// The sentence to show when `needs_resign`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    /// A sync running in the background (after a sign-in), or how the last one went.
    #[serde(default)]
    pub sync: SyncActivity,
}

/// The background sync, for "Syncing with your homeserver…" (sign-in shows "Signed in" at once and
/// syncs after).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncActivity {
    pub running: bool,
    /// What it is doing now, in words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    /// How long the last one took.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last: Option<SyncReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The session whose first sync this is (`PubkySync::id`): only it updates the activity, and
    /// a sign-in that replaces it resets what it left running.
    #[serde(skip)]
    pub owner: Option<u64>,
}

// ---- activity and import (integrations) ----

/// A track as an integration knows it; `uri` is a canonical music URL when available.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DescribedTrack {
    pub title: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub uri: Option<String>,
    /// A file path as another player knew it; matched exactly, then by file name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The song's ISRC, when the other app knows it (a service playlist).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    /// The song's MusicBrainz recording id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mbid: Option<String>,
}

impl From<pm_library::ImportedTrack> for DescribedTrack {
    fn from(t: pm_library::ImportedTrack) -> Self {
        Self {
            title: t.title,
            artist: t.artist,
            album: t.album,
            uri: None,
            path: t.path,
            isrc: None,
            mbid: None,
        }
    }
}

/// Query for `POST /v1/playlists/import/file`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ImportFileQuery {
    /// Playlist name; defaults to the file's own name or its stem.
    #[serde(default)]
    pub name: Option<String>,
    /// The uploaded file's name, used to pick the format and the default name.
    #[serde(default)]
    pub file: Option<String>,
    /// `m3u`, `csv` or `xlsx` when the name does not say.
    #[serde(default)]
    pub format: Option<String>,
    /// An id for this import: sent again with it, the file makes no second collection.
    #[serde(default)]
    pub import_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordActivity {
    pub track: DescribedTrack,
    /// `local`, `roon`, or a streaming service name.
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordedActivity {
    /// The listen post's id; empty when the history is off.
    pub id: String,
    pub uri: String,
    pub track_id: Option<i64>,
    /// `false` when the listen history is off: nothing was written.
    #[serde(default = "yes")]
    pub recorded: bool,
}

fn yes() -> bool {
    true
}

// ---- listen history (listens.rs) ----

/// Where the node writes listens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ListenHistory {
    /// Nothing is written.
    Off,
    /// `/priv/music/v1/posts/` (the default).
    #[default]
    Private,
    /// `/pub/music/v1/posts/`, for everyone to see.
    Public,
}

/// `GET /v1/me/listens/settings`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListenSettings {
    pub history: ListenHistory,
    /// Listens the node holds under each root.
    #[serde(default)]
    pub private: u64,
    #[serde(default)]
    pub public: u64,
}

/// `PUT /v1/me/listens/settings`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetListenSettings {
    pub history: ListenHistory,
}

/// `?limit=&before=` (microseconds) for a page of the history.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ListenPage {
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub before: Option<i64>,
}

/// One play in the history.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListenEntry {
    /// The listen post's id; `None` for a play kept on this node only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The music URL (`track:<id>` for a library song without one).
    pub uri: String,
    /// Microseconds.
    pub played_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ActivitySource>,
    /// The zone it played on, for a play the node recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
    /// `private` or `public` (a listen post), or `node` (a play kept on this node only: from
    /// before the history setting, while it was off, or of a song without a music URL).
    pub visibility: String,
    /// On the homeserver (a listen post that was pushed).
    pub synced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListenPageResult {
    pub listens: Vec<ListenEntry>,
    /// `before` for the next page, `None` at the end.
    #[serde(default)]
    pub next: Option<i64>,
}

/// `?period=week|month|year|all&limit=`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ListenStatsQuery {
    #[serde(default)]
    pub period: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TopTrack {
    pub uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
    pub plays: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TopArtist {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<i64>,
    pub plays: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListenStats {
    pub period: String,
    /// Microseconds; `None` for all time.
    pub since: Option<i64>,
    pub listens: u64,
    pub top_tracks: Vec<TopTrack>,
    /// From the library's songs (a listen of a song not in the library has no artist here).
    pub top_artists: Vec<TopArtist>,
}

/// `POST /v1/me/listens/visibility {public}`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MoveListens {
    pub public: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MovedListens {
    /// Listens queued to move (the next sync moves them).
    pub moved: usize,
}

/// `DELETE /v1/me/listens?local=`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DeleteListens {
    /// Also forget the node's own play counts (Home's recently and most played).
    #[serde(default)]
    pub local: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeletedListens {
    /// Listen posts deleted (here now, on the homeserver with the next sync).
    pub deleted: usize,
    /// Plays the node forgot (`local=true`).
    pub plays_cleared: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityEntry {
    pub id: String,
    pub uri: String,
    pub played_at: i64,
    pub source: ActivitySource,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    pub track: Option<Track>,
    pub synced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportPlaylist {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub tracks: Vec<DescribedTrack>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportedPlaylist {
    pub id: String,
    pub name: String,
    /// Entries found in the file (or sent).
    pub parsed: usize,
    /// Lines matched to a song (the kept links are not counted: see `kept`).
    pub imported: usize,
    /// The lines no song, ISRC, MusicBrainz id or service link was found for.
    pub unresolved: Vec<DescribedTrack>,
    /// How many of those are in the collection anyway, as links: the web address the line named,
    /// else a MusicBrainz search for its words.
    #[serde(default)]
    pub kept: usize,
}

// ---- private files on the homeserver ----

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UploadFile {
    /// A library track to upload.
    #[serde(default)]
    pub track_id: Option<i64>,
    /// Or a path on the node.
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadedFile {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MirrorRequest {
    /// Where the files go; default: `From homeserver` in the first library folder.
    #[serde(default)]
    pub dest: Option<String>,
    /// Only say how many files and bytes it would be, and how many are here already.
    #[serde(default)]
    pub dry_run: bool,
}

/// `DELETE /v1/pubky/files`: private files to remove (only under the files folder).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoveFiles {
    pub paths: Vec<String>,
}

// ---- artists ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtistDetail {
    pub artist: ArtistSummary,
    pub albums: Vec<Album>,
}

/// A short "About" text, where it is from and the credit it needs.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct AboutText {
    pub text: String,
    /// `Wikipedia` or `TheAudioDB`.
    pub source: String,
    /// The article's title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// "Read more on Wikipedia".
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::web::serialize_link"
    )]
    pub url: Option<String>,
    /// The article's language (the reader's, else `en`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// `CC BY-SA 4.0` for Wikipedia.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub licence: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::web::serialize_link"
    )]
    pub licence_url: Option<String>,
}

/// The credit line a picture from Wikimedia Commons needs.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ImageCredit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// `CC BY-SA 3.0`, `Public domain`…
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub licence: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::web::serialize_link"
    )]
    pub licence_url: Option<String>,
    /// The file's page on Commons.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::web::serialize_link"
    )]
    pub file_page: Option<String>,
    /// `Wikimedia Commons`.
    pub source: String,
}

/// What open sources know about an artist (see `artist_info`).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct ArtistInfo {
    /// Opening paragraph of the Wikipedia article (in the reader's language, else English).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bio: Option<String>,
    /// The same text with its source, language and licence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<AboutText>,
    /// The portrait's credit when it is from Wikimedia Commons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_credit: Option<ImageCredit>,
    /// Origin, active years, genres, members (Wikidata, labels in the reader's language).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub facts: Vec<Fact>,
    /// "Also on": the artist on TIDAL, Qobuz, Spotify… from MusicBrainz's links.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub links: Vec<Version>,
    /// A portrait is cached; fetch it from `/v1/library/artists/{id}/image`.
    #[serde(default)]
    pub image: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wikipedia: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wikidata: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub musicbrainz: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    /// Where the portrait came from when not Wikimedia: `fanart.tv` or `TheAudioDB`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_from: Option<String>,
    /// Where the text came from when not Wikipedia: `TheAudioDB`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bio_from: Option<String>,
    /// Why there is nothing (no id, lookup running, nothing found).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenreDetail {
    pub genre: pm_library::GenreSummary,
    pub albums: Vec<Album>,
    pub tracks: Vec<Track>,
}

// ---- discovery ----

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DiscoverQuery {
    pub limit: Option<usize>,
    /// Trending window, `1h`..`90d`.
    pub window: Option<String>,
    pub cursor: Option<String>,
    /// Charts and search: `tracks`, `albums` or `artists`.
    #[serde(default, rename = "type")]
    pub type_: Option<String>,
    /// Search text (`/discover/search`).
    #[serde(default)]
    pub q: Option<String>,
    /// One card (`/discover/item`): its canonical or service URL.
    #[serde(default)]
    pub uri: Option<String>,
    /// Include Pinakes suggested tags on `/discover/tag/{label}` (`true` by default).
    #[serde(default)]
    pub suggested: Option<bool>,
}

// `POST /v1/discover/describe` and `DiscoverItem` live in `pm_sources::types` (re-exported above).

/// A link from an item page to another one (artist, album).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageLink {
    pub name: String,
    /// Page id (`lib-<n>`, `mb-…`, `isrc-…`, `u-…`); absent when there is no page yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

/// What kind of thing a fact is: something to read about the music (origin, years, genres, a
/// label), or a reference (an identifier, a raw URL, a file) the page keeps at its foot.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum FactKind {
    #[default]
    Fact,
    Ref,
}

/// One fact in an item page's About section.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Fact {
    pub label: String,
    pub value: String,
    /// `fact` (read about the music) or `ref` (an id, a URL, a file: the Details at the foot).
    #[serde(default)]
    pub kind: FactKind,
    /// A link, sent only when it is http or https (`web::web_link`): a Fact's link can
    /// come from anyone's data, and a `javascript:` one would run in the node's page.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::web::serialize_link"
    )]
    pub href: Option<String>,
}

/// `GET /v1/item/{kind}/{id}`: one item page (song, album, artist) from any
/// source, with the same sections everywhere (docs/ux/08-item-page.md).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ItemPage {
    /// `song`, `album` or `artist`.
    pub kind: String,
    /// This page's id (`lib-<n>`, `mb-…`, `isrc-…`, `u-…`).
    pub id: String,
    /// The canonical URL or the service link the page is about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    /// What tags, ratings and bookmarks attach to (`{track_id}`, `{album_id}`,
    /// `{artist_id}` or `{uri}`), for the existing `/v1/tags`, `/v1/reviews`
    /// and `/v1/bookmarks` calls.
    pub target: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<PageLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<PageLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// Where the item comes from: "Your library", "TIDAL", "Deezer", "Pubky".
    pub source: String,
    /// The same as a service id (`library`, `tidal`, `spotify`, `deezer`, a site's slug), for the
    /// page's own entry in the source row.
    #[serde(default)]
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plays_from: Option<PlaysFrom>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connect: Vec<String>,
    /// Pinakes is still reading this link.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reading: bool,
    /// The service's songs and albums are still on their way (they took longer than the page
    /// waits): the page shows the rest and asks again shortly.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
    #[serde(default)]
    pub songs: Vec<ItemTrack>,
    #[serde(default)]
    pub total_ms: u64,
    #[serde(default)]
    pub albums: Vec<ItemAlbum>,
    /// An artist's releases from a service: how much of the catalogue `albums` is (absent for the
    /// library, whose albums are all there).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalogue: Option<Catalogue>,
    /// Other recordings (a live take, a remaster, a radio edit), each with its own page.
    #[serde(default)]
    pub versions: Vec<Version>,
    /// The same recording on other sources, one per source, each with its own page (this page
    /// is one of them: the library file, the TIDAL track…).
    #[serde(default)]
    pub also_on: Vec<Version>,
    /// An artist's or album's sources that this one page stands for, the library first, each with
    /// its own link and (an album) its quality; empty when it has one source. The ids of all of
    /// them open this page (`one_page`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub joined: Vec<Version>,
    /// The id the page was opened with when that isn't its own: a generic id (`isrc-…`, `mb-…`)
    /// that shows the best instance by the play-from order, or another of the `joined` sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_as: Option<String>,
    /// Why Play uses another source than the page's own ("Deezer doesn't offer it in this
    /// country"); none when it plays the page's own source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plays_note: Option<String>,
    /// Why nothing on this page can play (the Internet Archive restricts the item): shown where
    /// the songs would be, with Play and Shuffle off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
    /// The song (album, artist) itself, on every source: its MusicBrainz or ISRC link. Tags
    /// "on the song" attach here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub song_uri: Option<String>,
    /// This instance's own link (the TIDAL track, the Deezer album…); none for a library file.
    /// Tags "on this source only" attach here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_pubky: Option<OnPubky>,
    #[serde(default)]
    pub about: Vec<Fact>,
    /// A short description (Wikipedia for library artists).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blurb: Option<String>,
    /// The "Open on" links (service pages), the item's own first.
    #[serde(default)]
    pub open_on: Vec<Version>,
    /// "People who tagged this also tagged" (once Pinakes ships `related`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub related: Vec<DiscoverItem>,
    /// An artist's upcoming concerts (once Pinakes keys event performers).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub concerts: Vec<DiscoverItem>,
    /// The About text with its source and licence (Wikipedia, in the reader's language).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about_text: Option<AboutText>,
    /// The picture's credit when it is from Wikimedia Commons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_credit: Option<ImageCredit>,
    /// What open sources say (About, its links, the picture) is being fetched: ask for the page
    /// again in a few seconds.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub about_pending: bool,
    /// Sidebar section the page belongs to (`albums`, `artists`, `discover`).
    pub section: String,
    /// A library artist's or album's MusicBrainz id (an album's release group) and where it came
    /// from: the tags, or the node's lookup. None while unmatched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mb_match: Option<pm_library::matching::MbMatch>,
    /// Pinakes suggested tags (`labels` and `genre` facts), ordered song -> album -> artist.
    #[serde(default)]
    pub suggested_tags: Vec<pm_library::suggested_tags::SuggestedTag>,
    /// Resolved podcast RSS feed URL when the item represents a podcast show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed_url: Option<String>,
    /// Subscribed podcast feed id when subscribed by the caller.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed_id: Option<String>,
    /// Whether the caller is subscribed when the item represents a podcast show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscribed: Option<bool>,
}

/// One song on an item page (an album's tracks, an artist's top songs).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ItemTrack {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no: Option<u32>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Queue URI (`tidal:track:…`, `deezer:track:…`, `spotify:track:…`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    /// The library track, when it plays from the library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    /// The service's page for this song (opens its own item page).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// The song's own page id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    /// A library song kept in several copies (homeserver copy, another format): every copy, the
    /// one `track_id` plays first. Empty, and left out, for a song with one copy.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub versions: Vec<pm_library::TrackVersion>,
}

/// `GET /v1/discover/contents`: what is inside an item, from the service
/// it plays from (an album's songs; an artist's albums and top songs).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct ItemContents {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plays_from: Option<PlaysFrom>,
    /// Services that have it but are not connected.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connect: Vec<String>,
    #[serde(default)]
    pub tracks: Vec<ItemTrack>,
    /// Sum of the songs' durations.
    #[serde(default)]
    pub total_ms: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub albums: Vec<ItemAlbum>,
    /// An artist's: how much of the catalogue `albums` is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalogue: Option<Catalogue>,
    /// Why nothing here can play, when the source says so (an item the Internet Archive
    /// restricts): the page shows it instead of an empty list, with Play off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
}

/// `GET /v1/discover/play`: what to queue for an item.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayPlan {
    pub uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plays_from: Option<PlaysFrom>,
    /// Library track ids to queue (when `plays_from.service == "library"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub track_ids: Vec<i64>,
    /// Queue items to send to a zone (streamed by the node).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<pm_zones::QueueItem>,
    /// Spotify URIs for `POST /v1/sources/spotify/play` (mode `connect`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub spotify_uris: Vec<String>,
    /// Services that have it but are not connected ("Connect TIDAL").
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connect: Vec<String>,
    /// A 30 s preview the node can play when nothing full is available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<PlaysFrom>,
}

/// `GET /v1/discover/item`: one card with everything the node knows around it.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DiscoverDetail {
    pub item: DiscoverItem,
    /// Exact identities from Pinakes (`details.facts`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mbid: Option<String>,
    #[serde(default)]
    pub isrcs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_type: Option<String>,
    /// Who tagged it on Pubky (labels with counts, distinct taggers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_pubky: Option<OnPubky>,
    /// The library album with the same identity, when owned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_library_album: Option<i64>,
    /// MusicBrainz / Wikipedia facts for artists, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist_info: Option<ArtistInfo>,
    /// Pinakes is still reading this link: the page shows the provider's own
    /// data and asks again shortly.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reading: bool,
}

// ---- streaming sources ----

/// What Pubky (via Nexus) knows about one canonical URL: who tagged it and how.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OnPubky {
    pub uri: String,
    /// The indexer knows this URL.
    pub indexed: bool,
    /// Labels with how many people used them, most used first.
    pub tags: Vec<(String, u64)>,
    /// Distinct people across all labels (from the paged tagger lists).
    pub taggers: u64,
    /// Who used each label (raw z32 ids, the first few): the faces on a tag chip.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub faces: std::collections::BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DiscoverPage {
    /// Tag facets `(label, count)` when the upstream returned them.
    pub facets: Vec<(String, i64)>,
    pub items: Vec<DiscoverItem>,
}

// ---- pull outputs ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePull {
    /// URL segment: `GET /v1/outputs/pull/{name}/stream.wav`.
    pub name: String,
}

// ---- Pubky Ring sign-in ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginStarted {
    /// The homeserver records fetched network-first before this sign-in (the public homeserver,
    /// the identity signed in here before), with where each came from.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub records: Vec<pm_pubky::records::Freshened>,
    /// `pubkyauth://…` to scan or paste into Pubky Ring.
    pub url: String,
    /// The same as a QR code (SVG markup), for screens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_svg: Option<String>,
}

/// `POST /v1/auth/pubky/start` body (optional).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ControllerLoginStart {
    /// A renewal code from `POST /v1/auth/pubky/renewal`: the owner's page asks for the node's
    /// folders too, as the node needs new ones. Good until a renewal succeeds; ignored while the node needs none.
    #[serde(default)]
    pub renewal: Option<String>,
    /// The desktop or Android app: the owner's approval makes a sign-in for the device, kept apart
    /// from browser sessions (a browser's Log out and the browsers' cap leave it; Make a new token
    /// and a change of the node's identity end it).
    #[serde(default)]
    pub device: bool,
}

/// `POST /v1/auth/pubky/renewal`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginRenewal {
    /// For the next `/v1/auth/pubky/start` log ins, within 15 minutes and until a renewal
    /// succeeds; `null` while the node needs no new folders.
    pub renewal: Option<String>,
}

/// `POST /v1/auth/pubky/start`: a controller or browser sign-in with Pubky Ring.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControllerLoginStarted {
    pub id: String,
    /// `pubkyauth://…` to scan or open in Pubky Ring.
    pub url: String,
    /// Who must approve: the node's owner (z32 public key).
    pub owner: String,
    /// The owner's name and picture, for the Log in screen.
    pub owner_face: crate::profiles::LoginFace,
    /// The node's name ("Log in to …").
    pub node_name: String,
    /// Pubky Ring also asks the owner to approve new folders for the node (asked for with a
    /// `renewal` code, and its own session lacks them); an approval by the owner renews the
    /// node's session.
    #[serde(default)]
    pub renews: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_svg: Option<String>,
    /// Pubky Passport's origin (`[pubky] passport_base`): the page opens
    /// `<passport>/authorize#d=<url, URI-encoded>`, where Passport approves this same request and
    /// posts its approval to the same relay. Absent when the setting is not an https address.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passport: Option<String>,
}

/// `GET /v1/auth/pubky/poll?id=`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControllerLoginStatus {
    /// `pending`, `ok`, `denied` (another identity approved), `expired`.
    pub status: String,
    /// Once approved: the owner's browser session, or a listener's personal token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    /// `owner` or `listener` (accounts.rs), once signed in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// When `denied`: `not_owner` (someone the node doesn't know) or `no_access` (in People,
    /// without music access).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// When `denied`: who approved, and whose node this is, for the Log in screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approver: Option<crate::profiles::LoginFace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_face: Option<crate::profiles::LoginFace>,
}

impl ControllerLoginStatus {
    pub fn of(status: &str) -> Self {
        Self {
            status: status.into(),
            token: None,
            user: None,
            role: None,
            reason: None,
            approver: None,
            owner_face: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginStatus {
    /// `none`, `pending` or `signed_in`.
    pub status: String,
    pub user: Option<String>,
    pub url: Option<String>,
}

// ---- where playlist items play from (play_from.rs) ----

/// One source an item has on this node.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaySource {
    /// `library`, `tidal`, `spotify`, `deezer`, `archive`.
    pub service: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub label: String,
    /// `full`, `connect` (plays on a Spotify device), `preview` or `none` (not connected).
    pub mode: String,
    pub available: bool,
    /// The source the item plays from now.
    pub chosen: bool,
}

/// A playlist item, resolved: the chip, the pin and every source.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistItemPlay {
    pub index: usize,
    pub uri: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    pub image: Option<String>,
    pub page: Option<String>,
    pub site: Option<String>,
    pub duration_ms: Option<u64>,
    /// The library track, when the library is the chosen source.
    pub track_id: Option<i64>,
    /// The queue URI, when a streamed service is the chosen source.
    pub stream_uri: Option<String>,
    pub plays_from: Option<PlaysFrom>,
    /// The owner's pin, if any.
    pub pin: Option<pm_pubky::ItemSource>,
    /// Pinned, but that source is not usable here (the order decided instead).
    pub pin_unavailable: bool,
    pub sources: Vec<PlaySource>,
    /// Why nothing plays ("Not on your connected services").
    pub reason: Option<String>,
    /// Services that have it but are not connected.
    pub connect: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaylistPlayFrom {
    /// The order in use (the playlist's, else the node's).
    pub order: PlayOrder,
    /// Whether the playlist has its own order.
    pub own_order: bool,
    pub items: Vec<PlaylistItemPlay>,
}

/// A play order and what each service can do on this node.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayOrder {
    pub order: Vec<String>,
    pub services: Vec<PlayService>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayService {
    pub id: String,
    pub name: String,
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetPlayOrder {
    pub order: Vec<String>,
}

/// `PUT /v1/playlists/{id}/order`: `null` follows the node's order.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetPlaylistOrder {
    #[serde(default)]
    pub order: Option<Vec<String>>,
}

/// `PUT /v1/playlists/{id}/items/{index}/source`: no `service` means Auto (follow the playlist).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PinItemSource {
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub uri: Option<String>,
}

/// `PUT /v1/playlists/{id}/visibility`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetVisibility {
    pub public: bool,
}

// ---- playlists other people share (shared.rs) ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedLink {
    pub link: String,
}

/// Who a pasted link names, and which playlist if it names one.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedTarget {
    pub user: String,
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedPlaylistSummary {
    /// The author's key (z32).
    pub user: String,
    pub id: String,
    /// `pubky://<user>/pub/social/v1/posts/<id>`.
    pub link: String,
    pub name: String,
    pub description: Option<String>,
    pub items: usize,
    /// Microseconds.
    pub updated_at: i64,
    /// `list`, `grid` or `visual`.
    #[serde(default = "list_layout")]
    pub layout: String,
    #[serde(default)]
    pub tracks_only: bool,
}

/// Someone's public collection: its summary and every item.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedCollection {
    pub summary: SharedPlaylistSummary,
    pub entries: Vec<CollectionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedPlaylist {
    pub summary: SharedPlaylistSummary,
    /// Where each song plays from on this node.
    pub play_from: PlaylistPlayFrom,
    /// Every item with its kind, in the same order: a web page or a post shows as its card, not
    /// as a song that doesn't play.
    #[serde(default)]
    pub entries: Vec<CollectionEntry>,
}

/// `GET /v1/sources/jamendo/status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JamendoStatus {
    pub configured: bool,
    pub signed_in: bool,
    pub name: Option<String>,
    /// What the Jamendo app's redirect URL must allow (same domain).
    pub redirect_uri: String,
    /// The app's secret is on this node, so the Jamendo sign-in (likes, favourites) is offered.
    /// The project's built-in app ships only its client id: no sign-in.
    #[serde(default)]
    pub can_sign_in: bool,
}

// ---- your own Subsonic server as a source (pm_sources::opensubsonic) ----
pub use pm_sources::opensubsonic::{SubsonicPlaylist, SubsonicServerForm, SubsonicServerView};

// ---- Jellyfin (pm_sources::jellyfin) ----
pub use pm_sources::jellyfin::{JellyfinSignIn, JellyfinView};

// ---- ListenBrainz (listenbrainz.rs) ----

/// The connection as the UI sees it: never the token.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListenBrainzView {
    pub connected: bool,
    pub user: Option<String>,
    /// Whether plays are sent.
    pub submit: bool,
    /// Listens waiting to be sent.
    pub pending: usize,
}

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct ListenBrainzForm {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub submit: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ListenImport {
    pub imported: usize,
    /// Listens ListenBrainz could not name by a MusicBrainz recording.
    pub skipped: usize,
}

/// `POST /v1/listenbrainz/import?public=` : `public=true` confirms that the listens become public
/// (asked when the listen history setting is public).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ListenImportQuery {
    #[serde(default)]
    pub public: Option<bool>,
}

// ---- bulk upload to the homeserver's private storage (files.rs) ----

/// `POST /v1/pubky/files/upload`: what to copy. One of `album_id`, `track_ids` or `all`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UploadRequest {
    #[serde(default)]
    pub album_id: Option<i64>,
    #[serde(default)]
    pub track_ids: Vec<i64>,
    /// The whole library.
    #[serde(default)]
    pub all: bool,
    /// Library folders (a music folder, a folder in one, a share's or drive's key): every song
    /// under them.
    #[serde(default)]
    pub paths: Vec<String>,
    /// Only say how many files and bytes it would be.
    #[serde(default)]
    pub dry_run: bool,
}

/// One file a files job couldn't do, and why.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct JobError {
    /// The file (empty for a problem with the whole job).
    pub path: String,
    pub reason: String,
}

impl From<String> for JobError {
    fn from(reason: String) -> Self {
        JobError {
            path: String::new(),
            reason,
        }
    }
}

/// `GET /v1/pubky/files/jobs`: what the job chip shows.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct JobsView {
    /// The job running or paused now (a copy, an import or bringing files here).
    pub current: Option<UploadProgress>,
    /// Copies waiting their turn, in order.
    pub queued: Vec<UploadProgress>,
    /// The last copy's summary, until the next one starts or it is dismissed.
    pub last: Option<UploadProgress>,
}

fn no_count(n: &usize) -> bool {
    *n == 0
}

/// A files job between the node and the homeserver (`copy`: library → homeserver; `bring`:
/// homeserver → this node): planned (`dry_run`), running or finished.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct UploadProgress {
    pub id: String,
    /// `copy` or `bring`.
    #[serde(default)]
    pub kind: String,
    /// Bring: the folder the files go into.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dest: Option<String>,
    /// Bring: the homeserver files left out because they are empty or a second copy under a
    /// doubled name (Settings offers to remove them).
    #[serde(default)]
    pub broken: usize,
    /// Bring: the homeserver files left out this time because their size couldn't be read (not
    /// broken: the next bring looks again).
    #[serde(default)]
    pub unchecked: usize,
    #[serde(default)]
    pub cancelled: bool,
    pub total: usize,
    pub bytes_total: u64,
    /// Uploaded now.
    pub done: usize,
    pub bytes_done: u64,
    /// Already on the homeserver (same content), not sent again.
    pub skipped: usize,
    pub failed: usize,
    /// The file being sent.
    pub current: Option<String>,
    pub finished: bool,
    /// The last problems (50 for a copy), plainly, with the file each was about.
    pub errors: Vec<JobError>,
    /// Copies: `queued`, `running`, `paused`, `finished`, `cancelled` or `failed`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub state: String,
    /// Copies: what was picked, in a few words (`2 folders`, an album's title, `Your library`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Unix seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    /// Bytes per second over the last ~10 s, and the seconds left at that pace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed_bps: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eta_s: Option<u64>,
    /// The folder of the file being sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_folder: Option<String>,
    /// Every problem so far (`errors` keeps the last ones).
    #[serde(default, skip_serializing_if = "no_count")]
    pub errors_count: usize,
    /// Failed files a retry would send again; for a copy always there, also `0` once retried
    /// (the page then stops offering Retry failed, #237 review), left out for other jobs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_retryable: Option<usize>,
    /// It stopped because the homeserver is full.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub full: bool,
    /// Why it failed as a whole, plainly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Planned: the bytes of the files already there (`skipped`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_skipped: Option<u64>,
    /// Files left out because they are not audio (`._*` AppleDouble files, anything that doesn't
    /// probe as audio).
    #[serde(default)]
    pub not_audio: usize,
    /// Why the job stopped before its last file (space running out, failures in a row).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_reason: Option<String>,
    /// Planned (and dry runs): the bytes the copy may need, what is free on the bundled
    /// homeserver's disk, and what stays free for it. None for another homeserver.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needed_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserve_bytes: Option<u64>,
}

/// `GET /v1/health`: one outside part the node uses.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthPart {
    pub id: String,
    pub name: String,
    /// `ok`, `down` or `needs_sign_in`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// How long it took to answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ms: Option<u64>,
}

// ---- moving from Roon (roon_import.rs) ----

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RoonImportQuery {
    /// The export's file name (format and playlist name).
    #[serde(default)]
    pub file: Option<String>,
    /// Only report (default true).
    #[serde(default)]
    pub dry_run: Option<bool>,
    /// Roon favourites into bookmarks (default true). `favourites=` is the deprecated name.
    #[serde(default, alias = "favourites")]
    pub bookmarks: Option<bool>,
    /// Roon tags as public tags on Pubky (default false: they become public).
    #[serde(default)]
    pub tags: Option<bool>,
    /// A playlist export becomes a playlist (default true).
    #[serde(default)]
    pub playlist: Option<bool>,
    /// An id for this import: sent again with it, a playlist export makes no second playlist.
    #[serde(default)]
    pub import_id: Option<String>,
}

/// One row that did not come over, and why.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoonMiss {
    pub what: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RoonImportReport {
    pub kind: pm_library::roon::RoonKind,
    pub name: Option<String>,
    pub rows: usize,
    pub matched: usize,
    pub unmatched: usize,
    /// Matched, but without the canonical identity a bookmark, tag or playlist item needs.
    pub not_identified: usize,
    /// Bookmarks added (or that would be, in a dry run).
    pub bookmarks: usize,
    /// The same as `bookmarks`, for one release (deprecated name).
    pub favourites: usize,
    pub tags_added: usize,
    /// Roon tags Pubky cannot hold (too long, odd characters).
    pub tags_skipped: usize,
    /// Every Roon tag in the export, with how many rows carry it.
    pub tags_found: Vec<(String, usize)>,
    pub misses: Vec<RoonMiss>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playlist: Option<ImportedPlaylist>,
    pub dry_run: bool,
}
