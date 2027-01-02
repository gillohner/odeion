//! What the providers answer, in the shapes the node's `/v1` routes send (`pm-api` re-exports
//! these in its `types`).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    /// `ready`, or a reason it is not.
    pub status: String,
}

/// One search result of a streaming source: an album-like item or a single track.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SourceHit {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downloads: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// `item` (several tracks) or `track`.
    #[serde(default = "default_kind")]
    pub kind: String,
    /// Track hits: length, so a queue item knows it before the stream does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Artist hits: the library artist with the same name, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_artist_id: Option<i64>,
    /// Identity the service exposes, for matching against the library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upc: Option<String>,
    /// The library track or album with the same identity, when you already have it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_track_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_album_id: Option<i64>,
    /// Queue URI of a track hit (`tidal:track:…`, `deezer:track:…`, a stream URL).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_url: Option<String>,
    /// The source's own page for it.
    pub url: String,
}

fn default_kind() -> String {
    "item".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SourceResults {
    pub source: String,
    pub items: Vec<SourceHit>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SourceTrack {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_no: Option<u32>,
    /// Which disc of the album (track numbers start again on each), when the service says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disc_no: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// The archive's format label (`Flac`, `VBR MP3`, …).
    pub format: String,
    /// Direct stream URL.
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SourceItem {
    pub source: String,
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub licence: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub url: String,
    pub tracks: Vec<SourceTrack>,
    /// The library album with the same UPC, when you already have it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_album_id: Option<i64>,
    /// Whether tracks beyond the per-page limit were left out.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    /// Total tracks on the source when known and greater than the returned tracks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tracks: Option<usize>,
}

/// An artist on a streaming service with their albums.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceArtist {
    pub source: String,
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub url: String,
    /// The artist's releases on the service, newest first, each with the type the service gives
    /// it (bounded: see [`crate::releases::MAX_RELEASES`] and `catalogue`).
    pub albums: Vec<ArtistRelease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_artist_id: Option<i64>,
    /// What `albums` is out of the artist's whole catalogue on the service.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalogue: Option<Catalogue>,
}

/// One of an artist's releases on a service: the hit, and what the service says it is.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ArtistRelease {
    #[serde(flatten)]
    pub hit: SourceHit,
    #[serde(flatten)]
    pub release: ReleaseKind,
}

/// What a service says a release is. Only ever the service's own metadata: never guessed from
/// a title or a track count. Nothing known is `None`/`false` (the page lists it under "Other
/// releases").
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ReleaseKind {
    /// `album`, `ep` or `single`, as the service types the release; absent when it says nothing
    /// (or something else).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_type: Option<String>,
    /// The release date as the service gives it (`YYYY`, `YYYY-MM` or `YYYY-MM-DD`): newest first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub released: Option<String>,
    /// The service marks it a compilation (MusicBrainz's secondary type, Spotify's and Qobuz's
    /// compilation type).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub compilation: bool,
    /// MusicBrainz's secondary types, as it names them (`Live`, `Remix`, `Compilation`…).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secondary_types: Vec<String>,
}

/// How much of an artist's catalogue a list holds, honestly: whether every page arrived,
/// whether the fetch stopped at its bound, the service's own count when it gives one, and why a
/// list is partial or missing.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Catalogue {
    /// The service the list comes from (`tidal`, `deezer`, `spotify`, `qobuz`, `musicbrainz`).
    pub source: String,
    /// Every page arrived: the list is the artist's whole catalogue on that service.
    pub complete: bool,
    /// The fetch stopped at its bound and the service lists more.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    /// The service's own count of the artist's releases, when it gives one (TIDAL doesn't).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// Why the list is partial or missing (a page failed). Such a list is never cached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Where else a library album or track can be streamed from (Roon's "Versions").
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Version {
    pub source: String,
    /// Source item id (`album:<id>` / `track:<id>`), for `/v1/sources/{source}/items/{id}`.
    pub id: String,
    pub label: String,
    pub url: String,
    /// Queue URI when the version is a single track.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    /// This instance's own item page id (`lib-1`, `tidal-1`, `u-…`), when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// Probably the same song, not surely (Pinakes calls such links `maybe`): shown as that, and
    /// never used to join songs, tags or counts, or to play.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub maybe: bool,
    /// Who said it is the same song (`pinakes`, `tidal`, `qobuz`…), to trace a wrong link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

/// An album tile on an artist's item page.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ItemAlbum {
    /// The album's page id.
    #[serde(default)]
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub page: String,
    /// Its barcode, when the service says it: the same release elsewhere has it too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upc: Option<String>,
    /// What the service says the release is (artist pages).
    #[serde(flatten)]
    pub release: ReleaseKind,
}

/// What a check of a client or app answered (Settings' Check buttons).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckResult {
    pub ok: bool,
    pub detail: String,
}

/// Where an item plays from (the "Plays from" chip).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlaysFrom {
    /// `library`, `tidal`, `deezer`, `spotify`, `qobuz`.
    pub service: String,
    /// `track`, `album`, or `artist`.
    pub kind: String,
    /// Source item id (`track:<id>` / `album:<id>`); the library track or album id.
    pub id: String,
    /// Short text for the chip ("TIDAL", "Deezer · 30 s preview", "Your library · FLAC").
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// `preview` when the service only gives excerpts, `connect` when the
    /// service plays on its own device (Spotify Connect), else `full`.
    pub mode: String,
}

/// A person on a tag chip or in a list.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PersonCard {
    /// Raw z32 key.
    pub id: String,
    /// Their name, or a short form of the key when Nexus doesn't know them yet.
    pub name: String,
    /// `/v1/profiles/<id>/avatar`, when they have a picture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    /// The person signed in on this node.
    #[serde(default)]
    pub you: bool,
    /// You follow them.
    #[serde(default)]
    pub following: bool,
    /// Nexus has indexed them.
    #[serde(default)]
    pub known: bool,
    /// Whether `following` is known (`false` when Nexus failed/timed out and no fresh local note exists).
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub follow_known: bool,
}

fn default_true() -> bool {
    true
}

fn is_true(b: &bool) -> bool {
    *b
}

impl Default for PersonCard {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            avatar: None,
            you: false,
            following: false,
            known: false,
            follow_known: true,
        }
    }
}

impl<'de> Deserialize<'de> for PersonCard {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Raw {
            #[serde(default)]
            id: String,
            #[serde(default)]
            name: String,
            #[serde(default)]
            avatar: Option<String>,
            #[serde(default)]
            you: bool,
            #[serde(default)]
            following: bool,
            #[serde(default)]
            known: bool,
            #[serde(default = "default_true")]
            follow_known: bool,
        }
        let r = Raw::deserialize(d)?;
        Ok(Self {
            id: r.id,
            name: r.name,
            avatar: r.avatar,
            you: r.you,
            following: r.following,
            known: r.known,
            follow_known: r.follow_known,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DiscoverItem {
    /// Canonical music URL.
    pub uri: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    pub description: Option<String>,
    pub image: Option<String>,
    pub taggers: Option<u32>,
    /// The matching library track, when the user owns it.
    pub in_library: Option<pm_model::Track>,
    /// `track`, `album`, `artist` or `playlist` (from the card's type).
    #[serde(default)]
    pub kind: String,
    /// The service the card is from ("TIDAL", "Bandcamp", …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    /// Pinakes resource id, for `/v1/discover/item`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinakes_id: Option<String>,
    /// How many services carry the same thing (the Pinakes group).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_size: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    /// Queue URI when the node can stream the card's own page (TIDAL, Deezer, Qobuz).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playable: Option<String>,
    /// "Play on…" / "Open on…": the same thing on other services, tagged first.
    #[serde(default)]
    pub also_on: Vec<Version>,
    /// The card's own page (a service URL), when it is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// Where Play will take this from, resolved through the node's connected
    /// services: the library, else the best service link. `None` with
    /// `connect` naming the services that have it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plays_from: Option<PlaysFrom>,
    /// Services that have this item but are not connected to this node.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connect: Vec<String>,
    /// All entry URIs merged into this song row, so tag and bookmark removals act on every
    /// underlying own entry.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entry_uris: Vec<String>,
    /// Available sources ordered by play preference for this merged row.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<pm_model::SourceMeta>,
    /// Tags carried across the merged entries.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Other listings of the same song merged into this one (two Pinakes groups, a remaster).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub versions: u32,
    /// Why this item appears here (e.g. `"tagged #dub by Ana"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Person who tagged or shared it, when attributed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<PersonCard>,
    /// Label when this item appears only via a Pinakes suggested tag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested: Option<String>,
    /// Why naming this link failed (`None` when named or not looked up).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// `true` when the service answered 404 (no longer on the service).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gone: bool,
    /// `true` when the service refused with HTTP 429 (rate-limited).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rate_limited: bool,
    /// Resolved RSS feed URL when `kind == "podcast"` and a feed link is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed_url: Option<String>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// `POST /v1/discover/describe`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DescribeRequest {
    pub uris: Vec<String>,
    /// Return only locally cached names without querying upstream services.
    #[serde(default)]
    pub cached_only: bool,
}

/// Lightweight metadata for describing a bookmarked song, album, or artist link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DescribeMeta {
    pub title: String,
    pub artist: Option<String>,
    pub image: Option<String>,
}
