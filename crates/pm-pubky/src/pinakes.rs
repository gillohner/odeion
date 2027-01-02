//! Read-only client for the Pinakes card API (`/v1`), typed against
//! `docs/pinakes-openapi.json` (Pinakes 0.1.0, exported 2026-10-19). The parameters
//! `GET /v1/search` takes today are in `tests/fixtures/pinakes/search-parameters.json`
//! (0.3.1): it refuses any other with 400.
//!
//! Facts from §12 and the live instance:
//! * no auth, CORS open; per-IP budget 120 requests/min, `POST /v1/resolve` 30/min;
//! * keyset `cursor` + `limit` (max 500), no offsets; cursors die on restart;
//! * no push: poll `POST /v1/changes/lookup` for the links you hold;
//! * `GET /v1/resources/by-uri?uri=` reads one link in any spelling (api_shape 2; an
//!   older daemon matched the path as `/v1/resources/{id}` and answered 400, which
//!   [`PinakesClient::resource_by_uri`] still falls back from). Several links at once
//!   go through `POST /v1/resources/lookup`;
//! * `POST /v1/changes/lookup` takes `resource_ids`, not URIs;
//! * `facet` takes `tags`, `type` or both (`type,tags`): counts over the whole
//!   filtered set, by leaf type;
//! * `type` takes one schema.org type or up to 10, comma separated (any of them,
//!   each with its subtypes): [`MUSIC_TYPES`] is the list of a music search;
//! * `host` takes one host; `key` finds links by an exact id (`isrc:`, `upc:`, `mbid:`);
//! * `boost=wot_2` (with `viewer`) ranks what the viewer's network referenced higher
//!   and leaves nothing out; it needs a Nexus that serves the reach set, and an
//!   instance without one refuses the query (the caller repeats it without);
//! * a full read (`GET /v1/resources/{id}`, `by-uri`, `POST /v1/resolve`) is one flat
//!   object (`api_shape: 2`): `facts`, `aliases`, `updated_at`, … sit beside the card's own
//!   fields; an older daemon nested them under `details`, which [`ResourceDetail`] still reads;
//! * every card counts the public collections that hold its link (`collections`);
//!   `GET /v1/resources/{id}/collections` pages them as `{items, cursor}`;
//! * join with Nexus by **URL**, never by id;
//! * text is plain text: escape before rendering as HTML.
//!
//! Music typing (`MusicRecording`, `isrc`, `mbid`, `also_on`, …) is Pinakes
//! step 8, partly live already (Spotify and Deezer tracks come back as
//! `MusicRecording`). The optional fields on [`Card`] are there for it and
//! stay `None` until the daemon emits them.

use crate::config::PmPubkyConfig;
use reqwest::StatusCode;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const MAX_LIMIT: usize = 500;

/// The card types of a music search, for `type=` (at most 10, subtypes included:
/// `MusicPlaylist` covers `MusicAlbum` and `MusicRelease`). `Person` is here because
/// solo artists are `Person` cards.
pub const MUSIC_TYPES: [&str; 8] = [
    "MusicRecording",
    "MusicComposition",
    "MusicPlaylist",
    "MusicGroup",
    "Person",
    "MusicEvent",
    "PodcastSeries",
    "PodcastEpisode",
];

/// The card types [`Card::is_music`] keeps: songs, albums and artists.
pub const MUSIC_CARD_TYPES: [&str; 5] = [
    "MusicRecording",
    "MusicAlbum",
    "MusicGroup",
    "MusicComposition",
    "MusicRelease",
];

/// [`MUSIC_CARD_TYPES`] as the `type` parameter.
pub fn music_card_types() -> String {
    MUSIC_CARD_TYPES.join(",")
}

/// [`MUSIC_TYPES`] as the `type` parameter.
pub fn music_types() -> String {
    MUSIC_TYPES.join(",")
}
pub const LOOKUP_CHUNK: usize = 500;
/// Maximum URIs returned with MusicBrainz catalogue `labels` by `POST /v1/resources/lookup`.
/// Beyond 8 URIs Pinakes silently skips the rest without distinguishing skipped from unknown.
pub const CATALOGUE_LOOKUP_CHUNK: usize = 8;

/// Links every copy of the MusicBrainz catalogue has with labels (Queen; Radiohead's OK Computer):
/// what [`PinakesClient::musicbrainz_labels`] asks an instance that doesn't list its catalogues.
pub const WELL_KNOWN_LABELLED: [&str; 2] = [
    "https://musicbrainz.org/artist/0383dadf-2a4e-4d10-a46a-e9e041da8eb3",
    "https://musicbrainz.org/release-group/b1392450-e666-3926-a536-22c65f834433",
];
/// How long a yes to that question is good for, and a no (the catalogue can be off for a while).
const LABELS_CHECK_SECS: i64 = 86_400;
const NO_LABELS_CHECK_SECS: i64 = 3_600;

/// Instances that refused `referenced` (older ones), by address, with when: asked without it for
/// [`NO_REFERENCED_TTL`].
fn no_referenced() -> &'static Mutex<HashMap<String, Instant>> {
    static NO_REFERENCED: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    NO_REFERENCED.get_or_init(Default::default)
}
const NO_REFERENCED_TTL: Duration = Duration::from_secs(3_600);
const BUDGET_PER_MINUTE: usize = 120;

#[derive(Debug, thiserror::Error)]
pub enum PinakesError {
    #[error("transport: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("rate limited; retry after {retry_after:?}")]
    RateLimited { retry_after: Option<Duration> },
    #[error("service unavailable; retry after {retry_after:?}")]
    ServiceUnavailable { retry_after: Option<Duration> },
    #[error("not found")]
    NotFound,
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("cursor expired (410); restart pagination")]
    CursorGone,
    #[error("pending: the resource is being resolved (202)")]
    Pending(Box<ResourceDetail>),
    #[error("Pinakes returned {status}: {body}")]
    Status { status: u16, body: String },
    #[error("decode: {0}")]
    Decode(String),
    #[error("answer over {0} bytes")]
    TooLarge(usize),
}

/// The largest JSON answer [`PinakesClient`] reads before stopping.
pub const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;

impl From<crate::capped::ReadError> for PinakesError {
    fn from(e: crate::capped::ReadError) -> Self {
        match e {
            crate::capped::ReadError::TooLarge { max } => Self::TooLarge(max),
            crate::capped::ReadError::Read(err) => Self::Transport(err),
        }
    }
}

/// Geographic point, present on place and event cards only.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub lat: f64,
    pub lon: f64,
}

/// Hint that the same content exists on other services (never a merge).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupRef {
    pub id: String,
    pub size: i64,
}

/// Step 8: the same recording or release on another service, found through
/// exact MusicBrainz / Wikidata ids and marked `derived` with its source.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AlsoOn {
    /// Pinakes resource id of the other link (music step).
    #[serde(default)]
    pub id: Option<String>,
    pub uri: String,
    #[serde(default)]
    pub site: Option<String>,
    /// `true` when Pinakes derived the link (MusicBrainz, Wikidata, iTunes,
    /// Deezer) rather than someone on Pubky tagging it; derived links can be
    /// unavailable in some countries, which is why tagged links sort first.
    #[serde(default)]
    pub derived: Option<bool>,
    #[serde(default)]
    pub source: Option<String>,
    /// Where a derived link came from (`musicbrainz`, `wikidata`, …).
    #[serde(default)]
    pub via: Option<String>,
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

impl AlsoOn {
    /// Tagged by someone on Pubky (has its own card), not derived.
    pub fn is_tagged(&self) -> bool {
        self.id.is_some() && self.derived != Some(true)
    }
}

/// Whether Pinakes only calls a link probable (`kind: "maybe"`).
fn is_maybe(link: &Value) -> bool {
    link["kind"] == "maybe"
}

/// Where [`Card::probable`] is kept in [`Card::extra`].
const PROBABLE: &str = "probable";

/// The one card every route returns. Absent values are `None`, never `""`. `also_on` holds only
/// sure links: the ones Pinakes calls probable are in [`Card::probable`], so that nothing that joins
/// by `also_on` ever joins by one of those.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(remote = "Self")]
pub struct Card {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub uri: String,
    /// `ok`, `pending`, `unreachable`, `missing`, `error`.
    #[serde(default)]
    pub status: String,
    /// A schema.org type such as `MusicRecording`, `VideoObject`, `Event`.
    #[serde(rename = "type", default)]
    pub type_: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub point: Option<Point>,
    #[serde(default)]
    pub start: Option<String>,
    #[serde(default)]
    pub end: Option<String>,
    #[serde(default)]
    pub group: Option<GroupRef>,
    /// Licence credit to show under the card when present.
    #[serde(default)]
    pub attribution: Option<String>,
    #[serde(default)]
    pub event: Option<Value>,
    #[serde(default)]
    pub occurrence: Option<Value>,
    // ---- Music facts: land with Pinakes step 8, `None` until then ----
    #[serde(default)]
    pub isrc: Option<String>,
    #[serde(default)]
    pub upc: Option<String>,
    #[serde(default)]
    pub mbid: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    /// Seconds or ISO 8601, whichever step 8 settles on; kept as a value.
    #[serde(default)]
    pub duration: Option<Value>,
    #[serde(default)]
    pub also_on: Vec<AlsoOn>,
    /// How many public collection posts hold the card's link (`1000` means 1,000 or more);
    /// `None` from a daemon that does not count them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collections: Option<u64>,
    /// Public labels carried on the card (for example, genres or community tags).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    /// Attribution lines for fields read from third-party datasets (for example MusicBrainz).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub credits: Vec<Credit>,
    /// Events: up to 3 listings that are possibly the same event (a hint,
    /// never a merge).
    #[serde(default)]
    pub maybe_same: Vec<MaybeSame>,
    /// Any field this client does not know yet, preserved.
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

impl Serialize for Card {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        Card::serialize(self, s)
    }
}

impl<'de> Deserialize<'de> for Card {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut raw = Map::<String, Value>::deserialize(d)?;
        if let Some(Value::Array(links)) = raw.get_mut("also_on") {
            let (maybe, sure): (Vec<Value>, Vec<Value>) =
                std::mem::take(links).into_iter().partition(is_maybe);
            *links = sure;
            if !maybe.is_empty() {
                raw.insert(PROBABLE.into(), Value::Array(maybe));
            }
        }
        Card::deserialize(Value::Object(raw)).map_err(serde::de::Error::custom)
    }
}

impl Card {
    /// Links that are probably the same thing, as Pinakes says: to show as that, never to join by.
    pub fn probable(&self) -> Vec<AlsoOn> {
        let kept = self.extra.get(PROBABLE).cloned();
        kept.and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default()
    }
}

/// Attribution for one field or set of fields on a Pinakes card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Credit {
    #[serde(default)]
    pub field: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license_url: Option<String>,
}

/// Same-event hint on event and occurrence cards: starts within 300 s,
/// within 500 m, similar name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MaybeSame {
    pub id: String,
    pub uri: String,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub start: Option<String>,
    #[serde(default)]
    pub score: Option<f64>,
}

/// `facts` of a music card's full read (music step): exact identities and the
/// few catalogue facts Pinakes carries. Everything else comes from
/// MusicBrainz by `mbid` / `isrc`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Facts {
    #[serde(default)]
    pub mbid: Option<String>,
    /// Up to 8 ISRCs, `; `-separated as Pinakes sends them; see [`Facts::isrcs`].
    #[serde(default)]
    pub isrc: Option<String>,
    #[serde(default)]
    pub upc: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    /// `Group` or `Person` for artists.
    #[serde(default)]
    pub artist_type: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    /// The album the recording first appeared on (not a compilation).
    #[serde(default)]
    pub original_album: Option<String>,
    /// Genres as Pinakes joins them (`; `-separated); see [`Facts::genres`].
    #[serde(default)]
    pub genre: Option<String>,
    /// Seconds, sent as a string or a number.
    #[serde(default)]
    pub duration: Option<Value>,
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

impl Facts {
    pub fn genres(&self) -> Vec<String> {
        self.genre
            .as_deref()
            .unwrap_or("")
            .split([';', ','])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect()
    }

    pub fn isrcs(&self) -> Vec<String> {
        self.isrc
            .as_deref()
            .unwrap_or("")
            .split([';', ','])
            .map(|s| s.trim().to_ascii_uppercase())
            .filter(|s| !s.is_empty())
            .collect()
    }

    pub fn duration_secs(&self) -> Option<u64> {
        match &self.duration {
            Some(Value::Number(n)) => n.as_f64().map(|f| f.round() as u64),
            Some(Value::String(s)) => s.trim().parse::<f64>().ok().map(|f| f.round() as u64),
            _ => None,
        }
    }
}

impl Card {
    /// The artist as the card describes it: the facts when the card carries
    /// them, else the first segment of Pinakes's description
    /// ("Queen · A Night At The Opera · 5:55").
    pub fn artist_hint(&self) -> Option<String> {
        if let Some(a) = self.artist.as_ref().filter(|a| !a.trim().is_empty()) {
            return Some(a.clone());
        }
        if !self.is_music() || self.type_.as_deref() == Some("MusicGroup") {
            return None;
        }
        let d = self.description.as_deref()?.replace('\u{a0}', " ");
        let sep = if d.contains(" · ") {
            " · "
        } else if d.contains(" - ") {
            " - "
        } else {
            return None;
        };
        let first = d.split(sep).next().map(str::trim)?;
        let sentence = first.contains(" by ") || first.contains(" on ") || first.ends_with('.');
        (!first.is_empty() && first.len() <= 60 && !sentence).then(|| first.to_string())
    }

    pub fn is_ok(&self) -> bool {
        self.status == "ok"
    }

    pub fn is_music(&self) -> bool {
        self.type_
            .as_deref()
            .is_some_and(|t| MUSIC_CARD_TYPES.contains(&t))
    }
}

/// What a full read adds to the card. Pinakes sends these fields beside the card's own
/// (`api_shape: 2`); an older daemon nested them under `details`. Both land here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Details {
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub address: Option<Value>,
    #[serde(default)]
    pub bbox: Option<Vec<f64>>,
    #[serde(default)]
    pub tz: Option<String>,
    #[serde(default)]
    pub all_day: Option<bool>,
    #[serde(default)]
    pub event_status: Option<String>,
    #[serde(default)]
    pub attendance: Option<String>,
    #[serde(default)]
    pub venue: Option<Value>,
    #[serde(default)]
    pub organizer: Option<Value>,
    #[serde(default)]
    pub updated_at: Option<String>,
    /// Music step: exact identities and catalogue facts.
    #[serde(default, deserialize_with = "lenient_facts")]
    pub facts: Option<Facts>,
    /// Old nested shape only: every other link of the group, not only the
    /// one-per-service list on the card. A flat read's single list stays on the card.
    #[serde(default, deserialize_with = "sure_links")]
    pub also_on: Vec<AlsoOn>,
    /// Old nested shape only: events' up to 10 possibly-same listings.
    #[serde(default)]
    pub maybe_same: Vec<MaybeSame>,
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

/// The fields a flat read (`api_shape: 2`) carries at the top level that the older shape
/// nested under `details` (the last four land in [`Details::extra`], as they did there).
/// `also_on` and `maybe_same` are not among them: the card owns those.
const FLAT_DETAIL_FIELDS: [&str; 16] = [
    "aliases",
    "category",
    "address",
    "bbox",
    "tz",
    "all_day",
    "event_status",
    "attendance",
    "venue",
    "organizer",
    "updated_at",
    "facts",
    "from",
    "keys",
    "related",
    "related_total",
];

/// The links of an older card's `details` without the probable ones, which its card lists too.
fn sure_links<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<AlsoOn>, D::Error> {
    let links = Option::<Vec<Value>>::deserialize(d)?.unwrap_or_default();
    links
        .into_iter()
        .filter(|l| !is_maybe(l))
        .map(|l| serde_json::from_value(l).map_err(serde::de::Error::custom))
        .collect()
}

/// `facts` that don't read as [`Facts`] (a name that is not text) are dropped, not the read.
fn lenient_facts<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Facts>, D::Error> {
    Ok(Option::<Value>::deserialize(d)?.and_then(|v| serde_json::from_value(v).ok()))
}

/// `GET /v1/resources/{id}`, `GET /v1/resources/by-uri` and `POST /v1/resolve`: the card
/// plus what a full read adds. Reads the flat shape (`api_shape: 2`) and the older one with
/// a nested `details` object; serializes nested.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ResourceDetail {
    #[serde(flatten)]
    pub card: Card,
    #[serde(default)]
    pub details: Details,
}

impl<'de> Deserialize<'de> for ResourceDetail {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        let mut top = Map::<String, Value>::deserialize(deserializer)?;
        let details = match top.remove("details") {
            Some(Value::Object(nested)) => nested,
            Some(Value::Null) | None => FLAT_DETAIL_FIELDS
                .iter()
                .filter_map(|k| top.remove(*k).map(|v| (k.to_string(), v)))
                .collect(),
            Some(other) => {
                return Err(D::Error::custom(format!(
                    "details: expected an object, got {other}"
                )))
            }
        };
        let details = serde_json::from_value(Value::Object(details)).map_err(D::Error::custom)?;
        let card = serde_json::from_value(Value::Object(top)).map_err(D::Error::custom)?;
        Ok(Self { card, details })
    }
}

impl ResourceDetail {
    pub fn facts(&self) -> Facts {
        self.details.facts.clone().unwrap_or_default()
    }

    pub fn mbid(&self) -> Option<String> {
        self.details
            .facts
            .as_ref()
            .and_then(|f| f.mbid.clone())
            .or_else(|| self.card.mbid.clone())
    }

    pub fn isrcs(&self) -> Vec<String> {
        let mut v = self.facts().isrcs();
        if v.is_empty() {
            v.extend(self.card.isrc.iter().map(|s| s.to_ascii_uppercase()));
        }
        v
    }

    pub fn upc(&self) -> Option<String> {
        self.details
            .facts
            .as_ref()
            .and_then(|f| f.upc.clone())
            .or_else(|| self.card.upc.clone())
    }

    /// The full `also_on` list: the old nested `details` list when there is one, else the
    /// card's (a flat read's only list, up to 256 links).
    pub fn also_on(&self) -> &[AlsoOn] {
        if self.details.also_on.is_empty() {
            &self.card.also_on
        } else {
            &self.details.also_on
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TagFacet {
    pub label: String,
    pub count: i64,
}

/// One count of `facet=type`: a card type and how many matched.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TypeFacet {
    #[serde(rename = "type")]
    pub type_: String,
    pub count: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Facets {
    #[serde(default)]
    pub tags: Vec<TagFacet>,
    /// `facet=type`: counts by card type.
    #[serde(default, rename = "type")]
    pub types: Vec<TypeFacet>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchResponse {
    pub items: Vec<Card>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub facets: Option<Facets>,
    #[serde(default)]
    pub reach_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChangeLine {
    pub seq: i64,
    pub resource_id: String,
    /// Unix milliseconds.
    pub at: i64,
    /// `created`, `updated`, `aliased`, …
    pub class: String,
    #[serde(default)]
    pub fields: Vec<String>,
    #[serde(default)]
    pub occurrence: Option<String>,
    #[serde(default)]
    pub root: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChangePage {
    pub lines: Vec<ChangeLine>,
    pub next_cursor: i64,
    pub has_more: bool,
    #[serde(default)]
    pub oldest_cursor: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupMember {
    pub id: String,
    pub uri: String,
    #[serde(default)]
    pub site: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupDetail {
    pub id: String,
    #[serde(default)]
    pub best: Option<Card>,
    #[serde(default)]
    pub members: Vec<GroupMember>,
    #[serde(rename = "type", default)]
    pub type_: Option<String>,
    /// Exact keys the group joins on (`hub:mb:artist:<mbid>`, `hub:wikidata:Q…`).
    #[serde(default)]
    pub keys: Vec<String>,
    #[serde(default)]
    pub curated: Option<bool>,
}

/// A public collection post that holds a link (`/v1/resources/{id}/collections`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct CollectionRef {
    /// The post's `pubky://` URI.
    pub uri: String,
    /// The author's public key (z32).
    #[serde(default)]
    pub author: String,
}

/// One page of [`CollectionRef`]s: Pinakes sends `{items, cursor}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct CollectionsPage {
    #[serde(default, alias = "collections")]
    pub items: Vec<CollectionRef>,
    /// How many hold it in all, only if a daemon sends it (Pinakes does not: its cards
    /// carry the count, [`Card::collections`]).
    #[serde(default, alias = "count")]
    pub total: Option<u64>,
    /// The next page's cursor; `None` on the last page.
    #[serde(default, alias = "next_cursor")]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InfoCounts {
    pub resources: i64,
    pub references: i64,
    pub occurrences: i64,
}

/// A catalogue reported by `GET /v1/info`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct InfoCatalogue {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub enabled: bool,
}

/// `GET /v1/info`. The public listener sends `api_shape` and `limits`; `counts` and
/// `ingestion` only come from the admin listener's info.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Info {
    #[serde(default)]
    pub version: Option<String>,
    /// `2`: one flat object per card.
    #[serde(default)]
    pub api_shape: Option<u32>,
    #[serde(default)]
    pub limits: Map<String, Value>,
    #[serde(default)]
    pub counts: Option<InfoCounts>,
    #[serde(default)]
    pub ingestion: Vec<Value>,
    /// `None` from an instance that doesn't list its catalogues (0.2.0), which says nothing about
    /// them.
    #[serde(default)]
    pub catalogues: Option<Vec<InfoCatalogue>>,
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

impl Info {
    /// Whether this Pinakes instance serves the pre-loaded MusicBrainz catalogue (`labels`);
    /// `None` when it doesn't say.
    pub fn has_musicbrainz_catalogue(&self) -> Option<bool> {
        let listed = self.catalogues.as_ref()?;
        Some(listed.iter().any(|c| c.name == "musicbrainz" && c.enabled))
    }
}

/// Whether the Pinakes at `base` has MusicBrainz's labels, as [`PinakesClient::musicbrainz_labels`]
/// found it; kept by the caller, for that address only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LabelsCheck {
    pub base: String,
    pub on: bool,
    /// When it was found (Unix seconds).
    pub at: i64,
    /// Found by asking for [`WELL_KNOWN_LABELLED`] just now: that was a lookup, so the caller's next
    /// one waits its turn.
    #[serde(skip)]
    pub asked: bool,
}

/// `GET /v1/search` parameters. `None` fields are not sent.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SearchQuery {
    pub q: Option<String>,
    /// One schema.org type or up to 10, comma separated; ancestors match (`Event`
    /// matches `MusicEvent`).
    pub type_: Option<String>,
    /// Up to 5 labels, comma separated.
    pub tags: Option<String>,
    /// `all` to require every tag (at most 3), default any.
    pub match_: Option<String>,
    pub author: Option<String>,
    /// `following`, `friends`, or `wot_2` with `viewer` (what people in that set tagged).
    pub reach: Option<String>,
    /// `following`, `friends` or `wot_2` of `viewer`: what that set referenced ranks
    /// higher, nothing is left out. An instance whose Nexus serves no reach set
    /// refuses `wot_2`.
    pub boost: Option<String>,
    pub viewer: Option<String>,
    pub host: Option<String>,
    /// `activity`, `recent`, `distance` or `start`; `trending` with `window`
    /// arrives with Pinakes's music step (answers §3).
    pub sort: Option<String>,
    /// With `sort=trending`: `1h`–`90d`, e.g. `7d`. Ranks by tags made inside
    /// the window, not by event dates.
    pub window: Option<String>,
    /// Exact-id search across services: `mbid:<uuid>`, `isrc:<ISRC>`,
    /// `upc:<digits>` (music step, answers §3).
    pub key: Option<String>,
    /// RFC 3339, Unix ms or `now-7d`. Bounds the card's event `start`, so it
    /// excludes every card without a date (all music cards). Not a
    /// reference-time window.
    pub from: Option<String>,
    pub to: Option<String>,
    /// `tags`, `type` or `type,tags`.
    pub facet: Option<String>,
    /// `lat,lon` (needs `radius`, in metres).
    pub near: Option<String>,
    /// A resource id: rank what its taggers also referenced (when Pinakes ships it).
    pub related: Option<String>,
    pub radius: Option<String>,
    /// `group` for one row per group.
    pub collapse: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
    /// Only what someone referenced on Pubky, no card that only an imported catalogue has. A search
    /// by `tags` always asks so (`only_referenced`): Pinakes also finds a catalogue's own
    /// labels by them, which nobody on Pubky gave.
    pub referenced: bool,
}

impl SearchQuery {
    fn only_referenced(&self) -> bool {
        self.referenced || self.tags.is_some()
    }

    pub fn tags(tags: &str) -> Self {
        Self {
            tags: Some(tags.to_string()),
            ..Default::default()
        }
    }

    /// Every tagged link carrying an exact id: `mbid:<uuid>`, `isrc:<code>`,
    /// `upc:<barcode>`, `wikidata:<Q-id>`.
    pub fn key(key: &str) -> Self {
        Self {
            key: Some(key.to_string()),
            ..Default::default()
        }
    }

    /// A chart: `type_` (`MusicRecording` or `MusicAlbum`) ranked by tags made
    /// inside `window` (`24h`, `7d`, `30d`), one song across services one row.
    pub fn trending(type_: &str, window: &str) -> Self {
        Self {
            type_: Some(type_.to_string()),
            sort: Some("trending".to_string()),
            window: Some(window.to_string()),
            collapse: Some("group".to_string()),
            ..Default::default()
        }
    }

    pub(crate) fn to_pairs(&self) -> Vec<(&'static str, String)> {
        let mut v = Vec::new();
        let mut push = |k: &'static str, o: &Option<String>| {
            if let Some(x) = o {
                v.push((k, x.clone()));
            }
        };
        push("q", &self.q);
        push("type", &self.type_);
        push("tags", &self.tags);
        push("match", &self.match_);
        push("author", &self.author);
        push("reach", &self.reach);
        push("boost", &self.boost);
        push("viewer", &self.viewer);
        push("host", &self.host);
        push("sort", &self.sort);
        push("window", &self.window);
        push("key", &self.key);
        push("from", &self.from);
        push("to", &self.to);
        push("facet", &self.facet);
        push("near", &self.near);
        push("related", &self.related);
        push("radius", &self.radius);
        push("collapse", &self.collapse);
        push("cursor", &self.cursor);
        if self.only_referenced() {
            v.push(("referenced", "true".to_string()));
        }
        if let Some(l) = self.limit {
            v.push(("limit", l.clamp(1, MAX_LIMIT).to_string()));
        }
        v
    }
}

/// Client-side share of the per-IP budget: a sliding one-minute window.
#[derive(Clone)]
struct Budget {
    stamps: Arc<Mutex<VecDeque<Instant>>>,
    per_minute: usize,
}

impl Budget {
    fn new(per_minute: usize) -> Self {
        Self {
            stamps: Arc::new(Mutex::new(VecDeque::new())),
            per_minute,
        }
    }

    /// Wait until a request fits in the window, then record it.
    async fn acquire(&self) {
        loop {
            let wait = {
                let mut s = self.stamps.lock().expect("budget poisoned");
                let now = Instant::now();
                while s
                    .front()
                    .is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60))
                {
                    s.pop_front();
                }
                if s.len() < self.per_minute {
                    s.push_back(now);
                    None
                } else {
                    s.front()
                        .map(|t| Duration::from_secs(60).saturating_sub(now.duration_since(*t)))
                }
            };
            match wait {
                None => return,
                Some(d) => tokio::time::sleep(d.max(Duration::from_millis(10))).await,
            }
        }
    }
}

#[derive(Clone)]
pub struct PinakesClient {
    http: reqwest::Client,
    base: String,
    budget: Budget,
}

impl PinakesClient {
    pub fn new(config: &PmPubkyConfig) -> Result<Self, PinakesError> {
        Self::with_user_agent(&config.pinakes_base, &config.user_agent())
    }

    /// Client with an explicit `User-Agent` (for standalone phone mode).
    pub fn with_user_agent(pinakes_base: &str, user_agent: &str) -> Result<Self, PinakesError> {
        let http = reqwest::Client::builder()
            .user_agent(user_agent)
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            http,
            base: pinakes_base.trim_end_matches('/').to_string(),
            budget: Budget::new(BUDGET_PER_MINUTE),
        })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    fn url(&self, path: &str) -> String {
        format!("{}/v1{path}", self.base)
    }

    fn parse_retry_after(value: &str) -> Option<Duration> {
        let s = value.trim();
        if s.is_empty() {
            return None;
        }
        if let Ok(secs) = s.parse::<u64>() {
            return Some(Duration::from_secs(secs.min(86_400)));
        }
        // RFC 9110 IMF-fixdate: "Wed, 21 Oct 2015 07:28:00 GMT"
        let rest = s.split_once(',')?.1.trim();
        let parts: Vec<&str> = rest.split_whitespace().collect();
        if parts.len() != 5 || !parts[4].eq_ignore_ascii_case("GMT") {
            return None;
        }
        let day: i64 = parts[0].parse().ok()?;
        let month: i64 = match parts[1] {
            "Jan" => 1,
            "Feb" => 2,
            "Mar" => 3,
            "Apr" => 4,
            "May" => 5,
            "Jun" => 6,
            "Jul" => 7,
            "Aug" => 8,
            "Sep" => 9,
            "Oct" => 10,
            "Nov" => 11,
            "Dec" => 12,
            _ => return None,
        };
        let year: i64 = parts[2].parse().ok()?;
        let hms: Vec<&str> = parts[3].split(':').collect();
        if hms.len() != 3 {
            return None;
        }
        let hour: i64 = hms[0].parse().ok()?;
        let min: i64 = hms[1].parse().ok()?;
        let sec: i64 = hms[2].parse().ok()?;
        if !(1..=31).contains(&day)
            || !(0..=23).contains(&hour)
            || !(0..=59).contains(&min)
            || !(0..=60).contains(&sec)
        {
            return None;
        }
        // Days since Unix epoch (Howard Hinnant's civil-to-days algorithm)
        let y = if month <= 2 { year - 1 } else { year };
        let era = if y >= 0 { y } else { y - 399 } / 400;
        let yoe = y - era * 400;
        let m_adj = month + if month > 2 { -3 } else { 9 };
        let doy = (153 * m_adj + 2) / 5 + day - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        let days = era * 146_097 + doe - 719_468;
        let target_secs = days * 86_400 + hour * 3_600 + min * 60 + sec;
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs() as i64;
        let delta = (target_secs - now_secs).clamp(0, 86_400) as u64;
        Some(Duration::from_secs(delta))
    }

    fn retry_after_header(resp: &reqwest::Response) -> Option<Duration> {
        resp.headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(Self::parse_retry_after)
    }

    async fn send_once(
        &self,
        build: impl Fn() -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, PinakesError> {
        self.budget.acquire().await;
        let resp = build().send().await?;
        let retry_after = Self::retry_after_header(&resp);
        match resp.status() {
            StatusCode::TOO_MANY_REQUESTS => Err(PinakesError::RateLimited { retry_after }),
            StatusCode::SERVICE_UNAVAILABLE => Err(PinakesError::ServiceUnavailable { retry_after }),
            _ => Ok(resp),
        }
    }

    async fn send(
        &self,
        build: impl Fn() -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, PinakesError> {
        self.budget.acquire().await;
        let resp = build().send().await?;
        if resp.status() != StatusCode::TOO_MANY_REQUESTS {
            if resp.status() == StatusCode::SERVICE_UNAVAILABLE {
                return Err(PinakesError::ServiceUnavailable {
                    retry_after: Self::retry_after_header(&resp),
                });
            }
            return Ok(resp);
        }
        let retry_after = Self::retry_after_header(&resp);
        tracing::warn!(?retry_after, "pinakes rate limited; retrying once");
        tokio::time::sleep(
            retry_after
                .unwrap_or(Duration::from_secs(2))
                .min(Duration::from_secs(30)),
        )
        .await;
        self.budget.acquire().await;
        let resp = build().send().await?;
        if resp.status() == StatusCode::TOO_MANY_REQUESTS {
            return Err(PinakesError::RateLimited { retry_after });
        }
        if resp.status() == StatusCode::SERVICE_UNAVAILABLE {
            return Err(PinakesError::ServiceUnavailable {
                retry_after: Self::retry_after_header(&resp),
            });
        }
        Ok(resp)
    }

    async fn json<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, PinakesError> {
        let status = resp.status();
        let body = crate::capped::text(resp, MAX_JSON_BYTES).await?;
        match status {
            s if s.is_success() => serde_json::from_str(&body).map_err(|e| {
                PinakesError::Decode(format!("{e}: {}", body.chars().take(200).collect::<String>()))
            }),
            StatusCode::NOT_FOUND => Err(PinakesError::NotFound),
            StatusCode::BAD_REQUEST => Err(PinakesError::BadRequest(error_message(&body))),
            StatusCode::GONE => Err(PinakesError::CursorGone),
            s => Err(PinakesError::Status {
                status: s.as_u16(),
                body: error_message(&body),
            }),
        }
    }

    /// `/v1/info` as JSON, for what this instance ships (limits name its
    /// optional features) without depending on every field.
    pub async fn info_raw(&self) -> Result<Value, PinakesError> {
        let url = self.url("/info");
        let resp = self.send(|| self.http.get(&url)).await?;
        Self::json(resp).await
    }

    pub async fn info(&self) -> Result<Info, PinakesError> {
        let url = self.url("/info");
        let resp = self.send(|| self.http.get(&url)).await?;
        Self::json(resp).await
    }

    /// Single-attempt `/v1/info` for background checks: surfaces `429`/`503` immediately.
    pub async fn info_once(&self) -> Result<Info, PinakesError> {
        let url = self.url("/info");
        let resp = self.send_once(|| self.http.get(&url)).await?;
        Self::json(resp).await
    }

    /// Whether this instance has MusicBrainz's labels: what `/v1/info` says, and when it doesn't list
    /// its catalogues, whether one of [`WELL_KNOWN_LABELLED`] comes back with labels. That question
    /// is asked about once a day, after a no once an hour: `kept`, the last answer, is good until
    /// then. An error says nothing new, so the caller goes on with `kept`. Every request is sent once (`429`/`503` come back).
    pub async fn musicbrainz_labels(
        &self,
        kept: Option<&LabelsCheck>,
        now: i64,
    ) -> Result<LabelsCheck, PinakesError> {
        let found = |on, asked| LabelsCheck {
            base: self.base.clone(),
            on,
            at: now,
            asked,
        };
        if let Some(on) = self.info_once().await?.has_musicbrainz_catalogue() {
            return Ok(found(on, false));
        }
        // (a clock set back doesn't keep an answer for longer)
        let good = |k: &&LabelsCheck| {
            let secs = if k.on {
                LABELS_CHECK_SECS
            } else {
                NO_LABELS_CHECK_SECS
            };
            k.base == self.base && (0..secs).contains(&(now - k.at))
        };
        if let Some(k) = kept.filter(good) {
            return Ok(k.clone());
        }
        let cards = self
            .lookup_catalogue_once(&WELL_KNOWN_LABELLED.map(String::from))
            .await?;
        let labelled = |c: &Card| c.labels.as_ref().is_some_and(|l| !l.is_empty());
        Ok(found(cards.iter().any(labelled), true))
    }

    /// `GET /v1/search`. An older instance refuses `referenced` (400): asked once more without it,
    /// and when that works, without it from then on (a cursor is refused for reasons of its own).
    pub async fn search(&self, query: &SearchQuery) -> Result<SearchResponse, PinakesError> {
        let mut pairs = query.to_pairs();
        let refused = |at: &Instant| at.elapsed() < NO_REFERENCED_TTL;
        let memo = || no_referenced().lock().expect("referenced memo");
        let with = query.only_referenced() && !memo().get(&self.base).is_some_and(refused);
        if with {
            match self.search_pairs(&pairs).await {
                Err(e) if wot_reach_refused(&e) => return Err(e),
                Err(PinakesError::BadRequest(_)) => {}
                answer => return answer,
            }
        }
        pairs.retain(|(k, _)| *k != "referenced");
        let answer = self.search_pairs(&pairs).await;
        if with && query.cursor.is_none() && answer.is_ok() {
            memo().insert(self.base.clone(), Instant::now());
        }
        answer
    }

    async fn search_pairs(&self, pairs: &[(&'static str, String)]) -> Result<SearchResponse, PinakesError> {
        let borrowed: Vec<(&str, &str)> = pairs.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let url = crate::nexus::with_query(&self.url("/search"), &borrowed);
        let resp = self.send(|| self.http.get(&url)).await?;
        Self::json(resp).await
    }

    /// Cards for links you hold. Unknown links are simply absent from the
    /// result; order is not guaranteed. More than 500 URIs are chunked.
    pub async fn lookup(&self, uris: &[String]) -> Result<Vec<Card>, PinakesError> {
        let mut out = Vec::new();
        for chunk in uris.chunks(LOOKUP_CHUNK) {
            let url = self.url("/resources/lookup");
            let body = serde_json::json!({ "uris": chunk });
            let resp = self.send(|| self.http.post(&url).json(&body)).await?;
            let cards: Vec<Card> = Self::json(resp).await?;
            out.extend(cards);
        }
        Ok(out)
    }

    /// One card for one URI, or `None` if Pinakes has not seen it.
    pub async fn card_for_uri(&self, uri: &str) -> Result<Option<Card>, PinakesError> {
        Ok(self.lookup(&[uri.to_string()]).await?.into_iter().next())
    }

    async fn resource_by_uri_with(
        &self,
        uri: &str,
        single_attempt: bool,
    ) -> Result<Option<ResourceDetail>, PinakesError> {
        let url = crate::nexus::with_query(&self.url("/resources/by-uri"), &[("uri", uri)]);
        let resp = if single_attempt {
            self.send_once(|| self.http.get(&url)).await?
        } else {
            self.send(|| self.http.get(&url)).await?
        };
        match Self::json::<ResourceDetail>(resp).await {
            Ok(d) => Ok(Some(d)),
            Err(PinakesError::NotFound) => Ok(None),
            Err(PinakesError::BadRequest(_)) => {
                tracing::debug!("by-uri route not on this Pinakes yet; falling back to lookup");
                let card = if single_attempt {
                    self.lookup_catalogue_once(&[uri.to_string()])
                        .await?
                        .into_iter()
                        .next()
                } else {
                    self.card_for_uri(uri).await?
                };
                match card {
                    Some(card) => {
                        let url = self.url(&format!("/resources/{}", card.id));
                        let resp = if single_attempt {
                            self.send_once(|| self.http.get(&url)).await?
                        } else {
                            self.send(|| self.http.get(&url)).await?
                        };
                        Self::json(resp).await.map(Some)
                    }
                    None => Ok(None),
                }
            }
            Err(e) => Err(e),
        }
    }

    /// Full read for one URI (any spelling) via `GET /v1/resources/by-uri`,
    /// which ships in the next core release (answers §2). On the previous
    /// version the path matches `/resources/{id}` and answers 400, so this
    /// falls back to `lookup` + `resource(id)`. `None` when Pinakes has not
    /// seen the link; never fetches.
    pub async fn resource_by_uri(&self, uri: &str) -> Result<Option<ResourceDetail>, PinakesError> {
        self.resource_by_uri_with(uri, false).await
    }

    /// Single-attempt `resource_by_uri`: never sleeps on `429`/`503` and surfaces `Retry-After`.
    pub async fn resource_by_uri_once(&self, uri: &str) -> Result<Option<ResourceDetail>, PinakesError> {
        self.resource_by_uri_with(uri, true).await
    }

    /// One URI's card with its "also on" list, for a search: `GET /v1/resources/by-uri`, and on a
    /// daemon without that route (it answers 400) the card from `lookup` with the list it carries,
    /// so never more than two requests. `None` when Pinakes has not seen the link; never fetches.
    pub async fn card_with_also_on(&self, uri: &str) -> Result<Option<(Card, Vec<AlsoOn>)>, PinakesError> {
        let url = crate::nexus::with_query(&self.url("/resources/by-uri"), &[("uri", uri)]);
        let resp = self.send(|| self.http.get(&url)).await?;
        match Self::json::<ResourceDetail>(resp).await {
            Ok(d) => {
                let also = d.also_on().to_vec();
                Ok(Some((d.card, also)))
            }
            Err(PinakesError::NotFound) => Ok(None),
            Err(PinakesError::BadRequest(_)) => Ok(self.card_for_uri(uri).await?.map(|c| {
                let also = c.also_on.clone();
                (c, also)
            })),
            Err(e) => Err(e),
        }
    }

    /// The public collections that hold a resource's links (`GET /v1/resources/{id}/collections`,
    /// Pinakes TASK-in-collections): newest first, the viewer's own first when `viewer` is given.
    /// A bare list is taken as the page too.
    pub async fn resource_collections(
        &self,
        id: &str,
        viewer: Option<&str>,
        limit: usize,
    ) -> Result<CollectionsPage, PinakesError> {
        let lim = limit.to_string();
        let mut q = vec![("limit", lim.as_str())];
        if let Some(v) = viewer {
            q.push(("viewer", v));
        }
        let url = crate::nexus::with_query(&self.url(&format!("/resources/{id}/collections")), &q);
        let resp = self.send(|| self.http.get(&url)).await?;
        let v: Value = Self::json(resp).await?;
        match v {
            Value::Array(a) => Ok(CollectionsPage {
                items: serde_json::from_value(Value::Array(a)).unwrap_or_default(),
                ..Default::default()
            }),
            v => serde_json::from_value(v).map_err(|e| PinakesError::Decode(e.to_string())),
        }
    }

    /// Full read with `details`, by Pinakes id.
    pub async fn resource(&self, id: &str) -> Result<ResourceDetail, PinakesError> {
        let url = self.url(&format!("/resources/{id}"));
        let resp = self.send(|| self.http.get(&url)).await?;
        Self::json(resp).await
    }

    /// What changed on resources you hold since `since` (`now-1d`, RFC 3339,
    /// or Unix ms as text). Takes Pinakes resource ids; see
    /// [`changes_for_uris`](Self::changes_for_uris) for URIs.
    pub async fn changes_lookup(
        &self,
        resource_ids: &[String],
        since: &str,
        cursor: Option<i64>,
        limit: Option<usize>,
    ) -> Result<ChangePage, PinakesError> {
        let url = self.url("/changes/lookup");
        let mut body = serde_json::json!({ "resource_ids": resource_ids, "since": since });
        if let Some(c) = cursor {
            body["cursor"] = c.into();
        }
        if let Some(l) = limit {
            body["limit"] = (l.min(MAX_LIMIT)).into();
        }
        let resp = self.send(|| self.http.post(&url).json(&body)).await?;
        Self::json(resp).await
    }

    /// Changes for URIs: one lookup to map URIs to ids, then the changes.
    pub async fn changes_for_uris(&self, uris: &[String], since: &str) -> Result<ChangePage, PinakesError> {
        let ids: Vec<String> = self.lookup(uris).await?.into_iter().map(|c| c.id).collect();
        if ids.is_empty() {
            return Ok(ChangePage {
                lines: vec![],
                next_cursor: 0,
                has_more: false,
                oldest_cursor: 0,
            });
        }
        self.changes_lookup(&ids, since, None, None).await
    }

    pub async fn group(&self, id: &str) -> Result<GroupDetail, PinakesError> {
        let url = self.url(&format!("/groups/{id}"));
        let resp = self.send(|| self.http.get(&url)).await?;
        Self::json(resp).await
    }

    /// Single-attempt bulk lookup chunked to `<= CATALOGUE_LOOKUP_CHUNK` (8) URIs per request
    /// so MusicBrainz catalogue cards are never silently truncated.
    pub async fn lookup_catalogue_once(&self, uris: &[String]) -> Result<Vec<Card>, PinakesError> {
        let mut out = Vec::new();
        for chunk in uris.chunks(CATALOGUE_LOOKUP_CHUNK) {
            let url = self.url("/resources/lookup");
            let body = serde_json::json!({ "uris": chunk });
            let resp = self.send_once(|| self.http.post(&url).json(&body)).await?;
            let cards: Vec<Card> = Self::json(resp).await?;
            out.extend(cards);
        }
        Ok(out)
    }

    /// Single-attempt bulk lookup for background jobs: surfaces `429`/`503` with `Retry-After`
    /// instead of sleeping and retrying.
    pub async fn lookup_once(&self, uris: &[String]) -> Result<Vec<Card>, PinakesError> {
        let mut out = Vec::new();
        for chunk in uris.chunks(LOOKUP_CHUNK) {
            let url = self.url("/resources/lookup");
            let body = serde_json::json!({ "uris": chunk });
            let resp = self.send_once(|| self.http.post(&url).json(&body)).await?;
            let cards: Vec<Card> = Self::json(resp).await?;
            out.extend(cards);
        }
        Ok(out)
    }

    /// Compose-time preview for a link nobody tagged yet. Synchronous for a
    /// few seconds, then `202` with a pending card, surfaced as
    /// [`PinakesError::Pending`]. Budget: 30/min per IP.
    pub async fn resolve(&self, uri: &str) -> Result<ResourceDetail, PinakesError> {
        let url = self.url("/resolve");
        let body = serde_json::json!({ "uri": uri });
        let resp = self.send(|| self.http.post(&url).json(&body)).await?;
        if resp.status() == StatusCode::ACCEPTED {
            let pending: ResourceDetail = Self::json(resp).await?;
            return Err(PinakesError::Pending(Box::new(pending)));
        }
        Self::json(resp).await
    }

    /// Single-attempt resolve for slow background jobs: never sleeps on `429`/`503` and
    /// surfaces `202` as [`PinakesError::Pending`].
    pub async fn resolve_once(&self, uri: &str) -> Result<ResourceDetail, PinakesError> {
        let url = self.url("/resolve");
        let body = serde_json::json!({ "uri": uri });
        let resp = self.send_once(|| self.http.post(&url).json(&body)).await?;
        if resp.status() == StatusCode::ACCEPTED {
            let pending: ResourceDetail = Self::json(resp).await?;
            return Err(PinakesError::Pending(Box::new(pending)));
        }
        Self::json(resp).await
    }
}

/// Pinakes instances that refused `reach=wot_2` (their Nexus serves no reach set), remembered per
/// Pinakes base URL for an hour.
fn no_wot_reach() -> &'static Mutex<HashMap<String, Instant>> {
    static NO_WOT: std::sync::OnceLock<Mutex<HashMap<String, Instant>>> = std::sync::OnceLock::new();
    NO_WOT.get_or_init(Default::default)
}

const NO_WOT_TTL: Duration = Duration::from_secs(3600);

/// Whether an error is Pinakes refusing `reach=wot_2` (`501` or `400` naming `wot_2`/`reach`).
pub fn wot_reach_refused(e: &PinakesError) -> bool {
    match e {
        PinakesError::Status { status: 501, .. } => true,
        PinakesError::BadRequest(m) => m.contains("wot_2") || m.contains("reach"),
        _ => false,
    }
}

/// True if this Pinakes base URL refused `reach=wot_2` within the last hour.
pub fn is_wot_reach_refused(base: &str) -> bool {
    no_wot_reach()
        .lock()
        .expect("wot memo")
        .get(base.trim_end_matches('/'))
        .is_some_and(|at| at.elapsed() < NO_WOT_TTL)
}

/// Remembers that `base` refused `reach=wot_2` for an hour.
pub fn remember_wot_reach_refused(base: &str) {
    let mut g = no_wot_reach().lock().expect("wot memo");
    if g.len() >= 128 {
        g.retain(|_, at| at.elapsed() < NO_WOT_TTL);
        if g.len() >= 128 {
            g.clear();
        }
    }
    g.insert(base.trim_end_matches('/').to_string(), Instant::now());
}

fn error_message(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
        .unwrap_or_else(|| body.chars().take(200).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_pairs_rename_and_clamp() {
        let q = SearchQuery {
            type_: Some("MusicRecording".into()),
            match_: Some("all".into()),
            limit: Some(9999),
            ..SearchQuery::tags("music")
        };
        let pairs = q.to_pairs();
        assert!(pairs.contains(&("type", "MusicRecording".into())));
        assert!(pairs.contains(&("match", "all".into())));
        assert!(pairs.contains(&("limit", "500".into())));
        assert!(!pairs.iter().any(|(k, _)| *k == "q"));
    }

    /// Pinakes refuses a search with a parameter it doesn't know (400). Every field is named here
    /// on purpose: a new one doesn't compile until it is in this test too.
    #[test]
    fn a_search_sends_only_parameters_pinakes_takes() {
        let x = || Some("x".to_string());
        let q = SearchQuery {
            q: x(),
            type_: x(),
            tags: x(),
            match_: x(),
            author: x(),
            reach: x(),
            boost: x(),
            viewer: x(),
            host: x(),
            sort: x(),
            window: x(),
            key: x(),
            from: x(),
            to: x(),
            facet: x(),
            near: x(),
            related: x(),
            radius: x(),
            collapse: x(),
            cursor: x(),
            limit: Some(1),
            referenced: true,
        };
        let taken: Vec<String> =
            serde_json::from_str(include_str!("../tests/fixtures/pinakes/search-parameters.json")).unwrap();
        let refused: Vec<&str> = q
            .to_pairs()
            .into_iter()
            .map(|(k, _)| k)
            .filter(|k| !taken.iter().any(|t| t == k))
            .collect();
        assert!(refused.is_empty(), "Pinakes takes no {refused:?}");
    }

    #[test]
    fn error_message_extracts_json_error() {
        assert_eq!(
            error_message(r#"{"error":"facet must be tags"}"#),
            "facet must be tags"
        );
        assert_eq!(error_message("plain"), "plain");
    }

    #[tokio::test]
    async fn budget_window_admits_up_to_limit_without_waiting() {
        let b = Budget::new(3);
        let t = Instant::now();
        b.acquire().await;
        b.acquire().await;
        b.acquire().await;
        assert!(t.elapsed() < Duration::from_millis(50));
    }

    #[test]
    fn a_search_by_tags_asks_only_for_what_people_referenced() {
        let sent = |q: SearchQuery| q.to_pairs().iter().any(|p| *p == ("referenced", "true".into()));
        assert!(sent(SearchQuery::tags("techno")));
        assert!(sent(SearchQuery {
            sort: Some("recent".into()),
            referenced: true,
            ..Default::default()
        }));
        // A search for words also finds music nobody on Pubky knows yet
        assert!(!sent(SearchQuery {
            q: Some("techno".into()),
            ..Default::default()
        }));
        assert!(!sent(SearchQuery::key("isrc:GBUM71029604")));
    }

    /// A stand-in Pinakes that answers 400 to a search with one of `refused`, and the searches it
    /// was asked.
    async fn searched(refused: &'static [&'static str]) -> (PinakesClient, Arc<Mutex<Vec<String>>>) {
        use axum::{extract::RawQuery, http, response::IntoResponse, routing, Json, Router};
        let asked: Arc<Mutex<Vec<String>>> = Default::default();
        let noted = asked.clone();
        let search = move |RawQuery(q): RawQuery| async move {
            let q = q.unwrap_or_default();
            noted.lock().unwrap().push(q.clone());
            if refused.iter().any(|r| q.contains(r)) {
                let e = Json(serde_json::json!({ "error": "a query parameter could not be read" }));
                return (http::StatusCode::BAD_REQUEST, e).into_response();
            }
            Json(serde_json::json!({ "items": [] })).into_response()
        };
        let app = Router::new().route("/v1/search", routing::get(search));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (PinakesClient::with_user_agent(&base, "test").unwrap(), asked)
    }

    #[tokio::test]
    async fn an_older_pinakes_is_asked_once_more_without_referenced() {
        let (p, asked) = searched(&["referenced"]).await;
        for _ in 0..2 {
            assert!(p.search(&SearchQuery::tags("techno")).await.is_ok());
        }
        let first = "tags=techno&referenced=true";
        assert_eq!(*asked.lock().unwrap(), [first, "tags=techno", "tags=techno"]);

        // A query refused for another reason says nothing about `referenced`
        let (p, asked) = searched(&["window"]).await;
        let bad = SearchQuery {
            window: Some("x".into()),
            ..SearchQuery::tags("techno")
        };
        assert!(p.search(&bad).await.is_err());
        assert!(p.search(&SearchQuery::tags("techno")).await.is_ok());
        assert_eq!(asked.lock().unwrap().last().unwrap(), first);

        // Nor does a cursor of a search made without it, which only that search takes
        let (p, asked) = searched(&["cursor=c1&referenced"]).await;
        let next = SearchQuery {
            cursor: Some("c1".into()),
            ..SearchQuery::tags("techno")
        };
        assert!(p.search(&next).await.is_ok());
        assert!(p.search(&SearchQuery::tags("techno")).await.is_ok());
        assert_eq!(asked.lock().unwrap().last().unwrap(), first);
    }

    /// A stand-in Pinakes: its `/v1/info`, the labels its lookup gives every link (`Err`: a
    /// status), and how many lookups it was asked.
    async fn stand_in(
        info: Value,
        labels: Result<Vec<&'static str>, u16>,
    ) -> (PinakesClient, Arc<std::sync::atomic::AtomicUsize>) {
        use axum::{http, response::IntoResponse, routing, Json, Router};
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = asked.clone();
        let lookup = move |Json(body): Json<Value>| async move {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let labels = match labels {
                Ok(l) => l,
                Err(status) => return http::StatusCode::from_u16(status).unwrap().into_response(),
            };
            let uris = body["uris"].as_array().cloned().unwrap_or_default();
            let card = |u| serde_json::json!({ "id": "c", "uri": u, "status": "ok", "labels": labels });
            Json(uris.into_iter().map(card).collect::<Vec<_>>()).into_response()
        };
        let app = Router::new()
            .route("/v1/info", routing::get(|| async { Json(info) }))
            .route("/v1/resources/lookup", routing::post(lookup));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (PinakesClient::with_user_agent(&base, "test").unwrap(), asked)
    }

    #[tokio::test]
    async fn listed_catalogues_say_whether_musicbrainzs_labels_are_there() {
        let one = |on: bool| serde_json::json!({ "catalogues": [{ "name": "musicbrainz", "enabled": on }] });
        for (info, on) in [
            (one(true), true),
            (one(false), false),
            (serde_json::json!({ "catalogues": [] }), false),
        ] {
            // (what the lookup would say doesn't count)
            let (p, asked) = stand_in(info, Ok(vec!["rock"])).await;
            assert_eq!(p.musicbrainz_labels(None, 100).await.unwrap().on, on);
            assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 0, "no lookup");
        }
    }

    #[tokio::test]
    async fn without_the_list_a_well_known_link_is_looked_up_once_a_day() {
        let asked_of = |n: &Arc<std::sync::atomic::AtomicUsize>| n.load(std::sync::atomic::Ordering::SeqCst);
        let old = || serde_json::json!({ "version": "0.2.0", "api_shape": 2 });
        let (p, asked) = stand_in(old(), Ok(vec!["rock"])).await;
        let first = p.musicbrainz_labels(None, 1_000).await.unwrap();
        assert!(first.on && first.asked);
        // Kept through JSON, as the callers keep it; good for a day, and only for this address
        let kept: LabelsCheck = serde_json::from_str(&serde_json::to_string(&first).unwrap()).unwrap();
        let again = p.musicbrainz_labels(Some(&kept), 1_000 + 86_399).await.unwrap();
        assert!(again.on && !again.asked);
        assert_eq!(asked_of(&asked), 1);
        let next_day = p.musicbrainz_labels(Some(&kept), 1_000 + 86_400).await.unwrap();
        assert!(next_day.asked && next_day.at == 1_000 + 86_400);
        assert_eq!(asked_of(&asked), 2);

        let (bare, asked) = stand_in(old(), Ok(vec![])).await;
        let no = bare.musicbrainz_labels(Some(&kept), 1_001).await.unwrap();
        assert!(!no.on);
        assert_eq!(asked_of(&asked), 1, "another address is asked for itself");
        // A no is asked again after an hour
        for (later, asked_then) in [(3_599, 1), (3_600, 2)] {
            bare.musicbrainz_labels(Some(&no), 1_001 + later).await.unwrap();
            assert_eq!(asked_of(&asked), asked_then, "{later} s later");
        }

        // A check that fails says nothing: the caller keeps its yes
        let (busy, _) = stand_in(old(), Err(429)).await;
        let err = busy.musicbrainz_labels(None, 1_000).await.unwrap_err();
        assert!(matches!(err, PinakesError::RateLimited { .. }), "{err}");
        let (broken, _) = stand_in(old(), Err(500)).await;
        assert!(broken.musicbrainz_labels(None, 1_000).await.is_err());
    }

    #[test]
    fn retry_after_parses_seconds_and_http_date() {
        assert_eq!(
            PinakesClient::parse_retry_after("42"),
            Some(Duration::from_secs(42))
        );
        assert_eq!(
            PinakesClient::parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT"),
            Some(Duration::ZERO)
        );
        assert_eq!(PinakesClient::parse_retry_after("not-a-date"), None);
    }

    #[tokio::test]
    async fn oversized_json_answer_is_refused() {
        use axum::body::Body;
        use axum::routing::get;

        let chunk = vec![b' '; 64 * 1024];
        let count = MAX_JSON_BYTES / chunk.len() + 1;
        let mut sized = b"{}".to_vec();
        sized.resize(MAX_JSON_BYTES + 1, b' ');
        let app = axum::Router::new()
            .route("/sized/v1/info", get(move || async move { sized }))
            .route(
                "/streamed/v1/info",
                get(move || {
                    let chunk = chunk.clone();
                    async move {
                        let first = std::iter::once(Ok::<_, std::io::Error>(b"{}".to_vec()));
                        let rest = (0..count).map(move |_| Ok::<_, std::io::Error>(chunk.clone()));
                        Body::from_stream(futures_util::stream::iter(first.chain(rest)))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        for prefix in ["sized", "streamed"] {
            let client = PinakesClient::with_user_agent(&format!("http://{addr}/{prefix}"), "test").unwrap();
            let err = client.info_once().await.unwrap_err();
            assert!(
                matches!(err, PinakesError::TooLarge(max) if max == MAX_JSON_BYTES),
                "{prefix}: {err}"
            );
        }
    }
}
