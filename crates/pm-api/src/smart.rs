//! Smart playlists (UX review #9): songs chosen by rules over your library and your own Pubky
//! tags, worked out each time they're opened or played, so they change as the library does.
//! A playlist can also start from **seeds** (songs, artists, albums, genres; compare-music-assistant
//! #13): the pool is then the songs the library finds similar to them (the "keep playing" logic),
//! the rules narrow it, and a length in minutes and exclusions (artists, genres, songs, recently
//! played) trim it.
//! The rules are kept on the node (`smart.<id>`) and travel to the homeserver with the owner's
//! other settings; no new public object type.

use crate::accounts::{Caller, Who};
use crate::state::NodeState;
use crate::types::{DiscoverItem, PlayPlaylist, PlaySource, PlayedPlaylist, PlaysFrom};
use crate::{ApiError, ApiResult};
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use pm_model::{MusicUri, Track};
use rand::seq::SliceRandom;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

pub const KEY_PREFIX: &str = "smart.";

/// Owner smart-collection replication state alongside legacy `smart.<id>` rows. Kept outside
/// `smart.` so `settings.json` never carries sync tombstones or pending sets.
/// Partitioned per owner key (`smart_collections.owner.<z32>`) once an owner identity is known;
/// the bare key holds only unowned pre-sign-in state.
pub(crate) const OWNER_SMART_KEY: &str = "smart_collections.owner";
const OWNER_SMART_ROWS_OWNER_KEY: &str = "smart_collections.rows_owner";

/// The music feeds whose delete didn't reach the homeserver (it didn't answer, or the node wasn't
/// signed in): tried again in the background at the next smart playlist list or write, so none
/// stays there with nothing pointing to it (review of #159, L6). This node's own: not under
/// [`KEY_PREFIX`], so it isn't a smart playlist and isn't in the settings copy.
pub const GONE_FEEDS_KEY: &str = "smart_feeds.gone";

use pm_pubky::smart_rules::{
    check_rules, entry_excluded, entry_keeps as shared_entry_keeps, format_group_reason, norm_isrc, norm_tag,
    norm_url, normalize_rules, reach_matches_tags as shared_reach_matches_tags, service_label,
    text_val as text, Check, RuleTarget, GROUP_TRACK_CAP,
};
pub use pm_pubky::smart_rules::{Exclude, Rule, Rules, Seed};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SmartPlaylist {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub rules: Rules,
    /// Its music feed on the homeserver, for one with tags from the network.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed: Option<crate::smart_network::FeedRef>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SmartItem {
    pub uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plays_from: Option<PlaysFrom>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<PlaySource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub connect: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sites: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggested: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tagged_by: Vec<crate::smart_network::Tagger>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entry_uris: Vec<String>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Serialize)]
pub struct SmartResult {
    /// How many songs match before the limit.
    pub matched: usize,
    pub tracks: Vec<Track>,
    /// Unified deduplicated songs across library, tags, bookmarks, service bookmarks, and network.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<SmartItem>,
    /// Songs left out because one or more rules cannot be checked on them.
    #[serde(skip_serializing_if = "is_zero")]
    pub unchecked: usize,
    /// `true` while missing link ISRCs or MusicBrainz ISRC recording lists are resolving asynchronously.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub identity_pending: bool,
    /// Music people in the reach tagged (`reach` other than `me`): playable here first, then
    /// cards.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub network: Vec<crate::smart_network::NetworkItem>,
    /// Why `network` is empty (or an old answer) when it was asked for, in plain words.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network_note: Option<String>,
}

/// What each rule looks at, gathered once per evaluation.
struct Facts {
    bookmarks: HashSet<i64>,
    plays: HashMap<i64, (u64, i64)>,
    has_play_stats: bool,
    now: i64,
}

fn is_song_kind(kind: &str) -> bool {
    !matches!(kind, "album" | "artist" | "playlist")
}

fn url_is_non_song(u: &str) -> bool {
    if u.starts_with("library:album:") || u.starts_with("library:artist:") || u.starts_with("pubky://") {
        return true;
    }
    if let Ok(mu) = MusicUri::parse(u) {
        return match mu {
            MusicUri::ReleaseGroup { .. } | MusicUri::Release { .. } | MusicUri::Artist { .. } => true,
            MusicUri::Service(ref l) => l.kind != pm_model::ServiceLinkKind::Track,
            MusicUri::Recording { .. } | MusicUri::Isrc { .. } => false,
        };
    }
    crate::discover::service_link(u, true).is_some_and(|l| l.kind != "track")
}

#[derive(Clone, Default)]
struct PoolEntry {
    track: Option<Track>,
    uri: String,
    sites: Vec<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    year: Option<i32>,
    image: Option<String>,
    duration_ms: Option<u64>,
    user_tags: HashSet<String>,
    network_tags: HashSet<String>,
    suggested_tags: HashSet<String>,
    from_network: bool,
    bookmarked: bool,
    tagged_by: Vec<crate::smart_network::Tagger>,
    why: Option<String>,
    direct_tag_match: bool,
    plays: (u64, i64),
    site: Option<String>,
    page: Option<String>,
    playable: Option<String>,
    also_on: Vec<pm_sources::types::Version>,
    recording: Option<String>,
    entry_uris: Vec<String>,
    source_metas: Vec<pm_model::SourceMeta>,
}

impl PoolEntry {
    fn push_site(&mut self, site: &str) {
        let s = site.trim();
        if !s.is_empty() && !self.sites.iter().any(|x| x.eq_ignore_ascii_case(s)) {
            self.sites.push(s.to_string());
        }
    }

    fn push_entry_uri(&mut self, u: &str) {
        let t = u.trim();
        if !t.is_empty() && !self.entry_uris.iter().any(|x| x == t) {
            self.entry_uris.push(t.to_string());
        }
    }

    fn push_source_meta(&mut self, m: pm_model::SourceMeta) {
        if let Some(cur) = self
            .source_metas
            .iter_mut()
            .find(|x| x.service == m.service && x.url == m.url && x.track_id == m.track_id)
        {
            if cur.title.is_none() {
                cur.title = m.title;
            }
            if cur.artist.is_none() {
                cur.artist = m.artist;
            }
            if cur.album.is_none() {
                cur.album = m.album;
            }
            if cur.album_id.is_none() {
                cur.album_id = m.album_id;
            }
            if cur.image.is_none() {
                cur.image = m.image;
            }
            if cur.duration_ms.is_none() {
                cur.duration_ms = m.duration_ms;
            }
            if cur.year.is_none() {
                cur.year = m.year;
            }
            return;
        }
        self.source_metas.push(m);
    }

    /// Copy annotations and metadata from a non-library source onto this entry without replacing
    /// its own library file identity.
    fn apply_non_lib_annotations(&mut self, other: &PoolEntry) {
        if (self.uri.is_empty() || (!self.uri.starts_with("http") && other.uri.starts_with("http")))
            && !other.uri.is_empty()
        {
            self.uri = other.uri.clone();
        }
        for s in &other.sites {
            if !s.eq_ignore_ascii_case("Library") || self.track.is_some() {
                self.push_site(s);
            }
        }
        if self.title.is_none() {
            self.title = other.title.clone();
        }
        if self.artist.is_none() {
            self.artist = other.artist.clone();
        }
        if self.album.is_none() {
            self.album = other.album.clone();
        }
        if self.track.is_none() && self.year.is_none() {
            self.year = other.year;
        }
        if self.image.is_none() {
            self.image = other.image.clone();
        }
        if self.duration_ms.is_none() {
            self.duration_ms = other.duration_ms;
        }
        self.user_tags.extend(other.user_tags.iter().cloned());
        self.network_tags.extend(other.network_tags.iter().cloned());
        self.suggested_tags.extend(other.suggested_tags.iter().cloned());
        self.from_network |= other.from_network;
        self.bookmarked |= other.bookmarked;
        let merge_taggers = |dst: &mut Vec<crate::smart_network::Tagger>,
                             src: &[crate::smart_network::Tagger]| {
            for tb in src {
                match dst.iter_mut().find(|x| x.key == tb.key) {
                    Some(cur) => {
                        for l in &tb.labels {
                            if !cur.labels.contains(l) {
                                cur.labels.push(l.clone());
                            }
                        }
                    }
                    None => dst.push(tb.clone()),
                }
            }
        };
        if !self.direct_tag_match && other.direct_tag_match {
            self.tagged_by = if other.why.is_none() {
                other.tagged_by.clone()
            } else {
                Vec::new()
            };
        } else if self.direct_tag_match == other.direct_tag_match
            || (!self.direct_tag_match && other.why.is_some())
        {
            merge_taggers(&mut self.tagged_by, &other.tagged_by);
        }
        self.direct_tag_match |= other.direct_tag_match;
        if self.direct_tag_match {
            self.why = None;
        } else if self.why.is_none() {
            self.why = other.why.clone();
        }
        if other.plays.0 > self.plays.0 || (other.plays.0 == self.plays.0 && other.plays.1 > self.plays.1) {
            self.plays = other.plays;
        }
        if self.site.is_none() {
            self.site = other.site.clone();
        }
        if self.page.is_none() {
            self.page = other.page.clone();
        }
        if self.playable.is_none() {
            self.playable = other.playable.clone();
        }
        for v in &other.also_on {
            if !self
                .also_on
                .iter()
                .any(|x| norm_url(&x.url) == norm_url(&v.url) && x.source == v.source)
            {
                self.also_on.push(v.clone());
            }
        }
        for u in &other.entry_uris {
            self.push_entry_uri(u);
        }
        for m in &other.source_metas {
            self.push_source_meta(m.clone());
        }
        if self.recording.is_none() {
            self.recording = other.recording.clone();
        }
    }

    fn merge(&mut self, mut other: PoolEntry) {
        if self.track.is_none() {
            self.track = other.track.take();
        }
        if let Some(t) = self.track.as_ref() {
            if let Some(y) = t.album.as_ref().and_then(|a| a.year) {
                self.year = Some(y);
            }
        }
        self.apply_non_lib_annotations(&other);
    }
}

struct PoolSlot {
    entry: PoolEntry,
    absorbed_into: Option<usize>,
    matched_library: bool,
}

struct PoolBuilder {
    slots: Vec<PoolSlot>,
    keys: HashMap<String, Vec<usize>>,
}

impl PoolBuilder {
    fn new() -> Self {
        Self {
            slots: Vec::new(),
            keys: HashMap::new(),
        }
    }

    fn resolve(&mut self, mut idx: usize) -> usize {
        while let Some(next) = self.slots[idx].absorbed_into {
            if let Some(nn) = self.slots[next].absorbed_into {
                self.slots[idx].absorbed_into = Some(nn);
            }
            idx = next;
        }
        idx
    }

    fn push_keys(&mut self, keys: Vec<String>, idx: usize) {
        for k in keys {
            if !k.is_empty() {
                let list = self.keys.entry(k).or_default();
                if !list.contains(&idx) {
                    list.push(idx);
                }
            }
        }
    }

    fn insert(&mut self, mut entry: PoolEntry, mut keys: Vec<String>) -> usize {
        if let Some(t) = entry.track.clone() {
            let title = t.title.clone();
            let artist_str = (!t.artists.is_empty()).then(|| {
                t.artists
                    .iter()
                    .map(|a| a.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            });
            let album = t.album.as_ref().map(|a| a.title.clone());
            let album_id = t.album.as_ref().and_then(|a| a.id).map(|id| id.to_string());
            let image = t
                .album
                .as_ref()
                .and_then(|a| a.id)
                .map(|id| format!("/v1/art/album/{id}"));
            let year = t.album.as_ref().and_then(|a| a.year);
            let dur = t.duration_ms;
            entry.push_site("Library");
            entry.push_source_meta(pm_model::SourceMeta {
                service: "library".into(),
                name: "Your library".into(),
                url: None,
                label: format!("Your library · {}", t.file.format),
                mode: "full".into(),
                available: true,
                stream_uri: t.id.map(|i| format!("track:{}", i.0)),
                track_id: t.id.map(|i| i.0),
                title: Some(title.clone()),
                artist: artist_str.clone(),
                album: album.clone(),
                album_id,
                image,
                duration_ms: dur,
                year,
            });
            if entry.title.is_none() {
                entry.title = Some(title);
            }
            if entry.artist.is_none() {
                entry.artist = artist_str;
            }
            if entry.album.is_none() {
                entry.album = album;
            }
            if let Some(y) = year {
                entry.year = Some(y);
            }
            if entry.duration_ms.is_none() {
                entry.duration_ms = dur;
            }
        }
        // Non-chaining recording guard: if `keys` names more than one distinct MB recording, drop
        // all `mb:` keys so [R1, R2], [R2, R3], [R3, R4] never chain.
        let rec_strs: Vec<&str> = keys.iter().filter_map(|k| k.strip_prefix("mb:")).collect();
        let unique_rec = pm_pubky::song_identity::unambiguous_recording(&rec_strs);
        if rec_strs.len() > 1 && unique_rec.is_none() {
            keys.retain(|k| !k.starts_with("mb:"));
        }
        if entry.recording.is_none() {
            entry.recording = unique_rec;
        }
        let compat = |a: &Option<String>, b: &Option<String>| match (a, b) {
            (Some(x), Some(y)) => x == y,
            _ => true,
        };
        let raw_hits: Vec<usize> = keys
            .iter()
            .filter_map(|k| self.keys.get(k))
            .flatten()
            .copied()
            .collect();
        let mut hits: Vec<usize> = raw_hits.into_iter().map(|i| self.resolve(i)).collect();
        hits.sort_unstable();
        hits.dedup();
        hits.retain(|&h| compat(&self.slots[h].entry.recording, &entry.recording));

        // Distinct library files (different track IDs) never merge; non-library annotations apply
        // to every matching library file instead.
        if let Some(incoming_id) = entry.track.as_ref().and_then(|t| t.id).map(|i| i.0) {
            if let Some(&same) = hits.iter().find(|&&h| {
                self.slots[h].entry.track.as_ref().and_then(|t| t.id).map(|i| i.0) == Some(incoming_id)
            }) {
                self.slots[same].entry.merge(entry);
                self.push_keys(keys, same);
                return same;
            }
            for &h in &hits {
                if self.slots[h].entry.track.is_none() {
                    let ann = self.slots[h].entry.clone();
                    entry.apply_non_lib_annotations(&ann);
                    self.slots[h].matched_library = true;
                }
            }
            let idx = self.slots.len();
            self.slots.push(PoolSlot {
                entry,
                absorbed_into: None,
                matched_library: false,
            });
            self.push_keys(keys, idx);
            return idx;
        }

        let mut lib_hits = Vec::new();
        let mut nl_hits = Vec::new();
        for &h in &hits {
            if self.slots[h].entry.track.is_some() {
                lib_hits.push(h);
            } else {
                nl_hits.push(h);
            }
        }
        for &lh in &lib_hits {
            self.slots[lh].entry.apply_non_lib_annotations(&entry);
        }
        if let Some(&first_nl) = nl_hits.first() {
            self.slots[first_nl].entry.merge(entry);
            if !lib_hits.is_empty() {
                self.slots[first_nl].matched_library = true;
            }
            for &dup in &nl_hits[1..] {
                if !compat(
                    &self.slots[first_nl].entry.recording,
                    &self.slots[dup].entry.recording,
                ) {
                    continue;
                }
                let dep = self.slots[dup].entry.clone();
                let dep_matched = self.slots[dup].matched_library;
                self.slots[first_nl].entry.merge(dep);
                self.slots[first_nl].matched_library |= dep_matched;
                self.slots[dup].absorbed_into = Some(first_nl);
            }
            self.push_keys(keys, first_nl);
            first_nl
        } else {
            let idx = self.slots.len();
            self.slots.push(PoolSlot {
                entry,
                absorbed_into: None,
                matched_library: !lib_hits.is_empty(),
            });
            self.push_keys(keys, idx);
            idx
        }
    }

    fn finish(self) -> Vec<PoolEntry> {
        self.slots
            .into_iter()
            .filter(|s| s.absorbed_into.is_none() && !s.matched_library)
            .map(|s| s.entry)
            .collect()
    }
}

fn keys_for_uri(u: &str, out: &mut Vec<String>) {
    let t = u.trim();
    if t.is_empty() {
        return;
    }
    if let Some(id) = t
        .strip_prefix("library:track:")
        .and_then(|s| s.parse::<i64>().ok())
    {
        out.push(format!("lib:{id}"));
    }
    if let Ok(mu) = MusicUri::parse(t) {
        match &mu {
            MusicUri::Recording { mbid } => {
                out.push(format!("mb:{}", mbid.to_string().to_lowercase()));
            }
            MusicUri::Isrc { isrc } => out.push(format!("isrc:{}", norm_isrc(&isrc.to_string()))),
            _ => {}
        }
        out.push(format!("url:{}", norm_url(&mu.to_url())));
    }
    if let Some(l) = crate::discover::service_link(t, true) {
        out.push(format!("svc:{}:{}:{}", l.service, l.kind, l.id));
    }
    out.push(format!("url:{}", norm_url(t)));
}

fn track_keys(t: &Track) -> Vec<String> {
    let mut keys = Vec::new();
    if let Some(id) = t.id {
        keys.push(format!("lib:{}", id.0));
    }
    if let Some(mbid) = &t.recording_mbid {
        keys.push(format!("mb:{}", mbid.to_string().to_lowercase()));
    }
    if let Some(isrc) = &t.isrc {
        keys.push(format!("isrc:{}", norm_isrc(&isrc.to_string())));
    }
    if let Some(u) = t.publishable_uri() {
        keys_for_uri(&u.to_url(), &mut keys);
    }
    keys
}

struct PoolTarget<'a> {
    entry: &'a PoolEntry,
    artist_names: Vec<&'a str>,
    album_artist: Option<&'a str>,
    track_id: Option<i64>,
    genres: &'a [String],
    year: Option<i32>,
    bookmarked: bool,
    plays: u64,
    last_played: Option<i64>,
    has_play_stats: bool,
}

impl<'a> PoolTarget<'a> {
    fn new(entry: &'a PoolEntry, facts: &'a Facts) -> Self {
        let track = entry.track.as_ref();
        let track_id = track.and_then(|t| t.id).map(|i| i.0);
        let artist_names = track
            .map(|t| t.artists.iter().map(|a| a.name.as_str()).collect())
            .unwrap_or_default();
        let album_artist = track.and_then(|t| t.album.as_ref().and_then(|al| al.album_artist.as_deref()));
        let genres = track.map(|t| t.genres.as_slice()).unwrap_or(&[]);
        let year = track
            .and_then(|t| t.album.as_ref().and_then(|a| a.year))
            .or(entry.year);
        let bookmarked = entry.bookmarked || track_id.is_some_and(|id| facts.bookmarks.contains(&id));
        let plays = track_id
            .and_then(|id| facts.plays.get(&id))
            .map(|p| p.0)
            .unwrap_or(entry.plays.0);
        let last_played = track_id
            .and_then(|id| facts.plays.get(&id))
            .map(|p| p.1)
            .filter(|&l| l > 0);
        Self {
            entry,
            artist_names,
            album_artist,
            track_id,
            genres,
            year,
            bookmarked,
            plays,
            last_played,
            has_play_stats: facts.has_play_stats,
        }
    }
}

impl RuleTarget for PoolTarget<'_> {
    fn has_genres(&self) -> bool {
        self.entry.track.is_some()
    }
    fn has_play_stats(&self) -> bool {
        self.entry.track.is_some() && self.has_play_stats
    }
    fn has_artists(&self) -> bool {
        self.entry.track.is_some()
    }
    fn local_track_id(&self) -> Option<i64> {
        self.track_id
    }
    fn genres(&self) -> &[String] {
        self.genres
    }
    fn artist_names(&self) -> Vec<&str> {
        self.artist_names.clone()
    }
    fn album_artist(&self) -> Option<&str> {
        self.album_artist
    }
    fn artist_display(&self) -> Option<&str> {
        self.entry.artist.as_deref()
    }
    fn year(&self) -> Option<i32> {
        self.year
    }
    fn is_bookmarked(&self) -> bool {
        self.bookmarked
    }
    fn play_count(&self) -> u64 {
        self.plays
    }
    fn last_played_at(&self) -> Option<i64> {
        self.last_played
    }
    fn user_tags(&self) -> &HashSet<String> {
        &self.entry.user_tags
    }
    fn network_tags(&self) -> &HashSet<String> {
        &self.entry.network_tags
    }
}

pub(crate) fn check(r: &Rules) -> Result<(), ApiError> {
    check_rules(r).map_err(ApiError::bad_request)?;
    crate::smart_network::check(r)?;
    Ok(())
}

fn listener_key(c: &Caller) -> Result<Option<&str>, ApiError> {
    if c.role == crate::accounts::Role::Listener {
        let k = c
            .key
            .as_deref()
            .ok_or_else(|| ApiError::new(axum::http::StatusCode::FORBIDDEN, "listener identity missing"))?;
        Ok(Some(k))
    } else {
        Ok(None)
    }
}

/// The songs these rules pick right now.
fn facts(lib: &pm_library::Library) -> Result<Facts, ApiError> {
    let marked = crate::bookmarks::collect(lib)?;
    Ok(Facts {
        bookmarks: marked.tracks.iter().filter_map(|t| t.id.map(|i| i.0)).collect(),
        plays: lib.play_stats()?,
        has_play_stats: true,
        now: pm_library::db::now_unix(),
    })
}

fn reach_matches_tags(r: &Rules, wants: &[String], e: &PoolEntry) -> bool {
    if r.reach == "suggested" {
        if wants.is_empty() {
            return false;
        }
        return if r.tags_match == "all" {
            wants.iter().all(|w| e.suggested_tags.contains(w))
        } else {
            wants.iter().any(|w| e.suggested_tags.contains(w))
        };
    }
    shared_reach_matches_tags(r, wants, e.from_network, &e.user_tags, &e.network_tags)
}

fn entry_keeps(r: &Rules, excl_artists: &HashSet<String>, e: &PoolEntry, facts: &Facts) -> Check {
    shared_entry_keeps(r, excl_artists, &PoolTarget::new(e, facts), facts.now)
}

/// The songs behind the seeds: a song as itself; an artist's, an album's or a genre's songs (a
/// handful of each, so one big artist doesn't drown the rest).
fn seed_tracks(lib: &pm_library::Library, seeds: &[Seed]) -> Result<Vec<Track>, ApiError> {
    let mut out = Vec::new();
    for s in seeds {
        match s.kind.as_str() {
            "track" => out.extend(lib.get_track(pm_model::TrackId(s.id))?),
            "artist" => out.extend(lib.artist_tracks(s.id)?.into_iter().take(8)),
            "album" => out.extend(lib.album_tracks(s.id)?.into_iter().take(8)),
            "genre" => out.extend(lib.genre_tracks(s.id, 8)?),
            _ => {
                return Err(ApiError::bad_request(format!(
                    "seed kind {}: track, artist, album or genre",
                    s.kind
                )))
            }
        }
    }
    Ok(out)
}

#[derive(Clone)]
struct OwnerContext {
    owner: Option<String>,
    sync: Option<Arc<crate::sync::PubkySync>>,
}

impl OwnerContext {
    fn capture(s: &NodeState) -> Self {
        let lib = s.library.lock().expect("library poisoned");
        let sync = s.sync.lock().expect("sync lock").clone();
        let owner = Self::current_owner_locked(s, &lib, sync.as_ref());
        Self { owner, sync }
    }

    fn current_owner_locked(
        s: &NodeState,
        lib: &pm_library::Library,
        sync: Option<&Arc<crate::sync::PubkySync>>,
    ) -> Option<String> {
        if let Some(h) = sync {
            return Some(crate::sync::raw_key(h.z32()).to_string());
        }
        if let Some(k) = s.test_owner_z32() {
            return Some(crate::sync::raw_key(&k).to_string());
        }
        lib.get_setting(crate::sync::OWNER_Z32_KEY)
            .ok()
            .flatten()
            .map(|k| crate::sync::raw_key(&k).to_string())
    }

    fn verify_locked(&self, s: &NodeState, lib: &pm_library::Library) -> Result<(), ApiError> {
        let identity = s.sync.lock().expect("sync lock");
        match (&self.sync, identity.as_ref()) {
            (Some(orig), Some(cur)) if !orig.is_retired() && Arc::ptr_eq(orig, cur) => Ok(()),
            (None, None) if Self::current_owner_locked(s, lib, None) == self.owner => Ok(()),
            _ => Err(ApiError::new(
                axum::http::StatusCode::CONFLICT,
                "Pubky owner account changed meanwhile",
            )),
        }
    }
}

fn load_all_for(s: &NodeState, bound: &OwnerContext) -> Result<Vec<SmartPlaylist>, ApiError> {
    let mut v: Vec<SmartPlaylist> = {
        let lib = s.library.lock().expect("library poisoned");
        bound.verify_locked(s, &lib)?;
        reconcile_adopted_smart_for_locked(&lib, bound.owner.as_deref())?;
        let mut out = Vec::new();
        for (_, j) in lib.settings_with_prefix(KEY_PREFIX)? {
            if let Ok(sp) = serde_json::from_str::<SmartPlaylist>(&j) {
                out.push(sp);
            }
        }
        out
    };
    v.sort_by_key(|a| a.name.to_lowercase());
    Ok(v)
}

fn load_for(s: &NodeState, bound: &OwnerContext, id: &str) -> Result<SmartPlaylist, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    bound.verify_locked(s, &lib)?;
    reconcile_adopted_smart_for_locked(&lib, bound.owner.as_deref())?;
    load_row_lib(&lib, id)?.ok_or_else(|| ApiError::not_found("no such smart playlist"))
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct OwnerSmartState {
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    items: BTreeMap<String, pm_pubky::smart_prefs::StoredSmart>,
    #[serde(default)]
    deleted: BTreeMap<String, i64>,
    #[serde(default)]
    extra: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pending: BTreeSet<String>,
    #[serde(default)]
    needs_full: bool,
    #[serde(default)]
    adopted: BTreeSet<String>,
    #[serde(default)]
    feeds: BTreeMap<String, crate::smart_network::FeedRef>,
}

fn owner_smart_key(owner: Option<&str>) -> String {
    match owner {
        Some(z) => format!("{OWNER_SMART_KEY}.{}", crate::sync::raw_key(z)),
        None => OWNER_SMART_KEY.to_string(),
    }
}

fn gone_feeds_key(owner: Option<&str>) -> String {
    match owner {
        Some(z) => format!("{GONE_FEEDS_KEY}.{}", crate::sync::raw_key(z)),
        None => GONE_FEEDS_KEY.to_string(),
    }
}

fn to_stored_smart(p: &SmartPlaylist, updated_at: i64) -> pm_pubky::smart_prefs::StoredSmart {
    pm_pubky::smart_prefs::StoredSmart {
        id: p.id.clone(),
        name: p.name.clone(),
        rules: p.rules.clone(),
        updated_at,
    }
}

fn from_stored_smart(
    s: pm_pubky::smart_prefs::StoredSmart,
    feed: Option<crate::smart_network::FeedRef>,
) -> SmartPlaylist {
    SmartPlaylist {
        id: s.id,
        name: s.name,
        rules: s.rules,
        feed,
    }
}

fn load_row_lib(lib: &pm_library::Library, id: &str) -> Result<Option<SmartPlaylist>, ApiError> {
    let Some(raw) = lib.get_setting(&format!("{KEY_PREFIX}{id}"))? else {
        return Ok(None);
    };
    serde_json::from_str(&raw).map(Some).map_err(|e| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read smart collection {id}: {e}"),
        )
    })
}

fn store_smart_row_lib(lib: &pm_library::Library, p: &SmartPlaylist) -> Result<(), ApiError> {
    lib.set_setting(
        &format!("{KEY_PREFIX}{}", p.id),
        &serde_json::to_string(p).expect("serializes"),
    )?;
    Ok(())
}

fn delete_smart_row_lib(lib: &pm_library::Library, id: &str) -> Result<(), ApiError> {
    lib.delete_setting(&format!("{KEY_PREFIX}{id}"))?;
    Ok(())
}

fn gone_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
) -> Result<Vec<crate::smart_network::FeedRef>, ApiError> {
    let Some(raw) = lib.get_setting(&gone_feeds_key(owner))? else {
        return Ok(Vec::new());
    };
    serde_json::from_str(&raw).map_err(|e| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read pending smart feed deletes: {e}"),
        )
    })
}

fn edit_gone_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
    f: impl FnOnce(&mut Vec<crate::smart_network::FeedRef>),
) -> Result<(), ApiError> {
    let mut v = gone_lib(lib, owner)?;
    f(&mut v);
    let key = gone_feeds_key(owner);
    if v.is_empty() {
        lib.delete_setting(&key)?;
    } else {
        lib.set_setting(&key, &serde_json::to_string(&v).expect("serializes"))?;
    }
    Ok(())
}

fn queue_gone_feed_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
    f: crate::smart_network::FeedRef,
) -> Result<(), ApiError> {
    edit_gone_lib(lib, owner, |v| {
        if !v.iter().any(|g| g.id == f.id) {
            v.push(f);
        }
    })
}

fn load_owner_raw_lib(lib: &pm_library::Library, owner: Option<&str>) -> Result<OwnerSmartState, ApiError> {
    let Some(raw) = lib.get_setting(&owner_smart_key(owner))? else {
        return Ok(OwnerSmartState::default());
    };
    serde_json::from_str(&raw).map_err(|e| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read saved smart collections: {e}"),
        )
    })
}

fn save_owner_state_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
    st: &OwnerSmartState,
) -> Result<(), ApiError> {
    lib.set_setting(
        &owner_smart_key(owner),
        &serde_json::to_string(st).expect("serializes"),
    )?;
    Ok(())
}

fn smart_playlist_rows_lib(lib: &pm_library::Library) -> Result<Vec<(String, SmartPlaylist)>, ApiError> {
    let mut out = Vec::new();
    for (key, raw) in lib.settings_with_prefix(KEY_PREFIX)? {
        let Some(id) = key.strip_prefix(KEY_PREFIX) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let Ok(sp) = serde_json::from_str::<SmartPlaylist>(&raw) else {
            continue;
        };
        if sp.id != id || sp.name.trim().is_empty() {
            continue;
        }
        out.push((id.to_string(), sp));
    }
    Ok(out)
}

fn clear_smart_playlist_rows_lib(lib: &pm_library::Library) -> Result<(), ApiError> {
    for (id, _) in smart_playlist_rows_lib(lib)? {
        delete_smart_row_lib(lib, &id)?;
    }
    Ok(())
}

fn move_unowned_gone_feeds(lib: &pm_library::Library, target_owner: &str) -> Result<(), ApiError> {
    let target_key = gone_feeds_key(Some(target_owner));
    if lib.get_setting(&target_key)?.is_none() {
        if let Some(raw) = lib.get_setting(GONE_FEEDS_KEY)? {
            lib.set_setting(&target_key, &raw)?;
            lib.delete_setting(GONE_FEEDS_KEY)?;
        }
    }
    Ok(())
}

/// Ensure the SQLite `smart.<id>` compatibility table and `smart_collections.owner.<z32>` state
/// match `cur` without ever carrying another account's smart collections or tombstones across
/// an owner switch.
pub(crate) fn switch_active_owner_storage_lib(lib: &pm_library::Library, cur: &str) -> Result<(), ApiError> {
    let cur = crate::sync::raw_key(cur);
    let rows_owner = lib.get_setting(OWNER_SMART_ROWS_OWNER_KEY)?;
    if let Some(ref prev) = rows_owner {
        if crate::sync::same_key(prev, cur) {
            return Ok(());
        }
        let prev = crate::sync::raw_key(prev).to_string();
        // Keep any direct `smart.<id>` writes made while `prev` was active inside `prev`'s state
        // before clearing `smart.*` for `cur`.
        let mut prev_st = load_owner_raw_lib(lib, Some(&prev))?;
        let mut prev_changed = adopt_legacy_rows_into(lib, Some(&prev), &mut prev_st)?;
        if prev_st.owner.as_deref() != Some(prev.as_str()) {
            prev_st.owner = Some(prev.clone());
            prev_changed = true;
        }
        if prev_changed {
            save_owner_state_lib(lib, Some(&prev), &prev_st)?;
        }
        // Validate `cur`'s state before modifying `smart.*` so damaged state stays untouched.
        let mut cur_st = load_owner_raw_lib(lib, Some(cur))?;
        clear_smart_playlist_rows_lib(lib)?;
        for (id, item) in &cur_st.items {
            let feed = cur_st.feeds.get(id).cloned();
            store_smart_row_lib(lib, &from_stored_smart(item.clone(), feed))?;
        }
        if cur_st.owner.as_deref() != Some(cur) {
            cur_st.owner = Some(cur.to_string());
            save_owner_state_lib(lib, Some(cur), &cur_st)?;
        }
        lib.set_setting(OWNER_SMART_ROWS_OWNER_KEY, cur)?;
        return Ok(());
    }

    // First time `OWNER_SMART_ROWS_OWNER_KEY` is recorded (fresh node, pre-sign-in offline rows,
    // or upgrade from an older build).
    if lib.get_setting(OWNER_SMART_KEY)?.is_some() {
        let mut unowned = load_owner_raw_lib(lib, None)?;
        match unowned.owner.clone() {
            Some(prev) if !crate::sync::same_key(&prev, cur) => {
                let prev_norm = crate::sync::raw_key(&prev).to_string();
                let mut cur_st = load_owner_raw_lib(lib, Some(cur))?;
                if lib.get_setting(&owner_smart_key(Some(&prev_norm)))?.is_none() {
                    unowned.owner = Some(prev_norm.clone());
                    let _ = adopt_legacy_rows_into(lib, Some(&prev_norm), &mut unowned)?;
                    save_owner_state_lib(lib, Some(&prev_norm), &unowned)?;
                }
                move_unowned_gone_feeds(lib, &prev_norm)?;
                lib.delete_setting(OWNER_SMART_KEY)?;
                clear_smart_playlist_rows_lib(lib)?;
                for (id, item) in &cur_st.items {
                    let feed = cur_st.feeds.get(id).cloned();
                    store_smart_row_lib(lib, &from_stored_smart(item.clone(), feed))?;
                }
                cur_st.owner = Some(cur.to_string());
                save_owner_state_lib(lib, Some(cur), &cur_st)?;
                lib.set_setting(OWNER_SMART_ROWS_OWNER_KEY, cur)?;
                return Ok(());
            }
            _ => {
                if lib.get_setting(&owner_smart_key(Some(cur)))?.is_none() {
                    unowned.owner = Some(cur.to_string());
                    save_owner_state_lib(lib, Some(cur), &unowned)?;
                }
                move_unowned_gone_feeds(lib, cur)?;
                lib.delete_setting(OWNER_SMART_KEY)?;
            }
        }
    } else if let Some(prev_z32) = lib.get_setting(crate::sync::OWNER_Z32_KEY)? {
        if !crate::sync::same_key(&prev_z32, cur) {
            let prev_norm = crate::sync::raw_key(&prev_z32).to_string();
            let mut prev_st = load_owner_raw_lib(lib, Some(&prev_norm))?;
            if adopt_legacy_rows_into(lib, Some(&prev_norm), &mut prev_st)? {
                prev_st.owner = Some(prev_norm.clone());
                save_owner_state_lib(lib, Some(&prev_norm), &prev_st)?;
            }
            move_unowned_gone_feeds(lib, &prev_norm)?;
            let mut cur_st = load_owner_raw_lib(lib, Some(cur))?;
            clear_smart_playlist_rows_lib(lib)?;
            for (id, item) in &cur_st.items {
                let feed = cur_st.feeds.get(id).cloned();
                store_smart_row_lib(lib, &from_stored_smart(item.clone(), feed))?;
            }
            cur_st.owner = Some(cur.to_string());
            save_owner_state_lib(lib, Some(cur), &cur_st)?;
            lib.set_setting(OWNER_SMART_ROWS_OWNER_KEY, cur)?;
            return Ok(());
        }
        move_unowned_gone_feeds(lib, cur)?;
    }

    let _ = load_owner_raw_lib(lib, Some(cur))?;
    lib.set_setting(OWNER_SMART_ROWS_OWNER_KEY, cur)?;
    Ok(())
}

fn adopt_legacy_rows_into(
    lib: &pm_library::Library,
    owner: Option<&str>,
    st: &mut OwnerSmartState,
) -> Result<bool, ApiError> {
    let mut changed = false;
    for (id, sp) in smart_playlist_rows_lib(lib)? {
        let deleted_at = st
            .deleted
            .get(&id)
            .copied()
            .or_else(|| st.extra.get(&id).and_then(pm_pubky::smart_prefs::deleted_at_of));
        if let Some(cur) = st.items.get(&id).cloned() {
            if cur.rules.reach != "suggested" && deleted_at.is_some_and(|d| d >= cur.updated_at) {
                if let Some(f) = sp.feed {
                    queue_gone_feed_lib(lib, owner, f)?;
                }
                st.feeds.remove(&id);
                delete_smart_row_lib(lib, &id)?;
                st.adopted.insert(id);
                changed = true;
                continue;
            }
            if let Some(f) = sp.feed.as_ref() {
                if st.feeds.get(&id) != Some(f) {
                    st.feeds.insert(id.clone(), f.clone());
                    changed = true;
                }
            }
            if cur.rules.reach == "suggested" || cur.updated_at > 1 {
                let expected = from_stored_smart(cur, sp.feed.clone().or_else(|| st.feeds.get(&id).cloned()));
                if expected != sp {
                    store_smart_row_lib(lib, &expected)?;
                }
            }
            if st.adopted.insert(id) {
                changed = true;
            }
            continue;
        }
        if deleted_at.is_some_and(|d| d >= 1) {
            // Tombstoned on a newer device (`deleted_at >= 1`): never resurrect from `smart.<id>`
            // or an older node's `settings.json`.
            if let Some(f) = sp.feed {
                queue_gone_feed_lib(lib, owner, f)?;
            }
            st.feeds.remove(&id);
            delete_smart_row_lib(lib, &id)?;
            st.adopted.insert(id);
            changed = true;
            continue;
        }
        if st.adopted.contains(&id) {
            continue;
        }
        // First time adopting this genuinely unowned legacy `smart.<id>` row: use timestamp 1 so
        // newer remote edits and tombstones always win.
        let stored = to_stored_smart(&sp, 1);
        let synced_kind = stored.rules.reach != "suggested";
        if let Some(f) = sp.feed {
            st.feeds.insert(id.clone(), f);
        }
        st.items.insert(id.clone(), stored);
        st.adopted.insert(id.clone());
        if synced_kind {
            st.pending.insert(id);
            st.needs_full = true;
        }
        changed = true;
    }
    Ok(changed)
}

fn current_owner_key_lib(lib: &pm_library::Library) -> Option<String> {
    lib.get_setting(OWNER_SMART_ROWS_OWNER_KEY)
        .ok()
        .flatten()
        .or_else(|| lib.get_setting(crate::sync::OWNER_Z32_KEY).ok().flatten())
        .map(|k| crate::sync::raw_key(&k).to_string())
}

fn load_and_reconcile_owner_lib(
    lib: &pm_library::Library,
    explicit_owner: Option<&str>,
) -> Result<(OwnerSmartState, bool), ApiError> {
    let owner = explicit_owner
        .map(|k| crate::sync::raw_key(k).to_string())
        .or_else(|| current_owner_key_lib(lib));
    if let Some(ref cur) = owner {
        switch_active_owner_storage_lib(lib, cur)?;
    }
    let mut st = load_owner_raw_lib(lib, owner.as_deref())?;
    let mut changed = false;
    if let Some(ref cur) = owner {
        if st.owner.as_deref() != Some(cur.as_str()) {
            st.owner = Some(cur.clone());
            changed = true;
        }
    }
    changed |= adopt_legacy_rows_into(lib, owner.as_deref(), &mut st)?;
    if changed {
        save_owner_state_lib(lib, owner.as_deref(), &st)?;
    }
    Ok((st, changed))
}

/// Reconcile legacy `smart.<id>` rows (for instance right after `restore_settings` or
/// `take_in_settings` reads an older node's `settings.json`) without resurrecting deletions or
/// overwriting newer `prefs.json` edits.
pub(crate) fn reconcile_adopted_smart_for_locked(
    lib: &pm_library::Library,
    owner: Option<&str>,
) -> Result<(), ApiError> {
    let _ = load_and_reconcile_owner_lib(lib, owner)?;
    Ok(())
}

/// Record an owner smart collection save/update/pin into `OwnerSmartState` alongside `smart.<id>`,
/// verifying under the library lock that `bound` is still the active owner session.
fn record_owner_upsert(
    s: &NodeState,
    bound: &OwnerContext,
    prev_reach: Option<&str>,
    p: &SmartPlaylist,
    dropped_feed: Option<&crate::smart_network::FeedRef>,
) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    bound.verify_locked(s, &lib)?;
    let (mut st, _) = load_and_reconcile_owner_lib(&lib, bound.owner.as_deref())?;
    let prev_item_at = st.items.get(&p.id).map_or(0, |x| x.updated_at);
    let prev_del_at = st.deleted.get(&p.id).copied().unwrap_or(0);
    let extra_del_at = st
        .extra
        .get(&p.id)
        .and_then(pm_pubky::smart_prefs::deleted_at_of)
        .unwrap_or(0);
    let new_at = pm_pubky::smart_prefs::next_timestamp(prev_item_at.max(prev_del_at).max(extra_del_at));
    store_smart_row_lib(&lib, p)?;
    st.adopted.insert(p.id.clone());
    if let Some(f) = p.feed.clone() {
        st.feeds.insert(p.id.clone(), f);
    } else {
        st.feeds.remove(&p.id);
    }
    st.items.insert(p.id.clone(), to_stored_smart(p, new_at));
    if p.rules.reach == "suggested" {
        if prev_reach.is_some_and(|r| r != "suggested") {
            st.deleted.insert(p.id.clone(), new_at);
            st.pending.insert(p.id.clone());
        }
    } else {
        st.deleted.remove(&p.id);
        st.pending.insert(p.id.clone());
    }
    if let Some(f) = dropped_feed {
        queue_gone_feed_lib(&lib, bound.owner.as_deref(), f.clone())?;
    }
    save_owner_state_lib(&lib, bound.owner.as_deref(), &st)
}

fn record_owner_delete(
    s: &NodeState,
    bound: &OwnerContext,
    prev: &SmartPlaylist,
) -> Result<(bool, Option<crate::smart_network::FeedRef>), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    bound.verify_locked(s, &lib)?;
    let (mut st, _) = load_and_reconcile_owner_lib(&lib, bound.owner.as_deref())?;
    let prev_item = st.items.remove(&prev.id);
    let removed_feed = st.feeds.remove(&prev.id).or_else(|| prev.feed.clone());
    delete_smart_row_lib(&lib, &prev.id)?;
    let was_suggested =
        prev.rules.reach == "suggested" && prev_item.as_ref().is_none_or(|it| it.rules.reach == "suggested");
    let queue_tombstone = if !was_suggested {
        let prev_at = prev_item.map_or(0, |it| it.updated_at);
        let del_at = pm_pubky::smart_prefs::next_timestamp(prev_at);
        st.deleted.insert(prev.id.clone(), del_at);
        st.pending.insert(prev.id.clone());
        true
    } else {
        !st.pending.is_empty() || st.needs_full
    };
    if let Some(ref f) = removed_feed {
        queue_gone_feed_lib(&lib, bound.owner.as_deref(), f.clone())?;
    }
    save_owner_state_lib(&lib, bound.owner.as_deref(), &st)?;
    Ok((queue_tombstone, removed_feed))
}

pub(crate) fn merge_owner_from_remote_prefs_for_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
    prefs_val: &serde_json::Value,
) -> Result<bool, ApiError> {
    let owner_norm = owner
        .map(|k| crate::sync::raw_key(k).to_string())
        .or_else(|| current_owner_key_lib(lib));
    let (mut st, _) = load_and_reconcile_owner_lib(lib, owner_norm.as_deref())?;
    let old_items = st.items.clone();
    let old_deleted = st.deleted.clone();
    let old_extra = st.extra.clone();
    let to_queue = pm_pubky::smart_prefs::merge_smart_map(
        pm_pubky::smart_prefs::SmartStoreMut {
            items: &mut st.items,
            deleted: &mut st.deleted,
            extra: &mut st.extra,
        },
        prefs_val,
    )
    .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e))?;
    for (qid, _) in &to_queue {
        st.pending.insert(qid.clone());
    }
    for (id, old) in &old_items {
        if !st.items.contains_key(id) {
            if let Some(f) = load_row_lib(lib, id)?
                .and_then(|r| r.feed)
                .or_else(|| st.feeds.remove(id))
            {
                queue_gone_feed_lib(lib, owner_norm.as_deref(), f)?;
            }
            st.feeds.remove(id);
            delete_smart_row_lib(lib, id)?;
            let _ = old;
        }
    }
    for (id, item) in &st.items {
        let existing = load_row_lib(lib, id)?;
        let prev_changed = old_items.get(id) != Some(item) || existing.is_none();
        if prev_changed {
            let mut feed = existing
                .and_then(|r| r.feed)
                .or_else(|| st.feeds.get(id).cloned());
            if matches!(item.rules.reach.as_str(), "me" | "suggested") {
                if let Some(f) = feed.take() {
                    queue_gone_feed_lib(lib, owner_norm.as_deref(), f)?;
                }
            }
            if let Some(ref f) = feed {
                st.feeds.insert(id.clone(), f.clone());
            } else {
                st.feeds.remove(id);
            }
            store_smart_row_lib(lib, &from_stored_smart(item.clone(), feed))?;
        }
        st.adopted.insert(id.clone());
    }
    if st.items != old_items || st.deleted != old_deleted || st.extra != old_extra || !to_queue.is_empty() {
        save_owner_state_lib(lib, owner_norm.as_deref(), &st)?;
    }
    let has_remote_obj = prefs_val
        .get("smart_collections")
        .is_some_and(serde_json::Value::is_object);
    let local_unsaved = !to_queue.is_empty()
        || !st.pending.is_empty()
        || st.needs_full
        || (!has_remote_obj && owner_state_has_remote_entries(&st));
    Ok(local_unsaved)
}

fn owner_state_has_remote_entries(st: &OwnerSmartState) -> bool {
    st.items.values().any(|it| it.rules.reach != "suggested")
        || !st.deleted.is_empty()
        || !st.extra.is_empty()
}

pub(crate) fn owner_has_pending_prefs_for_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
) -> Result<bool, ApiError> {
    let (st, _) = load_and_reconcile_owner_lib(lib, owner)?;
    Ok(!st.pending.is_empty() || st.needs_full)
}

pub(crate) fn owner_has_synced_data_for_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
) -> Result<bool, ApiError> {
    let (st, _) = load_and_reconcile_owner_lib(lib, owner)?;
    Ok(!st.pending.is_empty() || st.needs_full || owner_state_has_remote_entries(&st))
}

/// Overlay merged `smart_collections` onto `prefs`, starting from `remote_base`'s
/// `smart_collections` (when present) so newer local layout edits never wipe remote smart
/// collections, nor drop tombstones/unknown future entries.
pub(crate) fn apply_owner_smart_to_prefs_for_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
    prefs: &mut crate::prefs::Prefs,
    remote_base: Option<&crate::prefs::Prefs>,
) -> Result<bool, ApiError> {
    let (st, _) = load_and_reconcile_owner_lib(lib, owner)?;
    let remote_smart = remote_base.and_then(|r| r.extra.get("smart_collections"));
    let local_smart = prefs.extra.get("smart_collections");
    if !owner_state_has_remote_entries(&st) && remote_smart.is_none() && local_smart.is_none() {
        return Ok(false);
    }
    let mut val = serde_json::to_value(&*prefs)
        .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if let Some(rs) = remote_smart {
        val["smart_collections"] = rs.clone();
    } else if remote_base.is_some() || local_smart.is_some_and(serde_json::Value::is_object) {
        if let Some(obj) = val.as_object_mut() {
            obj.remove("smart_collections");
        }
    }
    let now_ms = (pm_pubky::ids::now_micros() / 1000) as u64;
    let (_at, changed) = pm_pubky::smart_prefs::prepare_prefs_for_smart_write(
        &st.items,
        &st.deleted,
        &st.extra,
        &mut val,
        pm_pubky::smart_prefs::SmartWriteScope::All,
        now_ms,
    )
    .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e))?;
    if let Some(sc) = val.get("smart_collections").cloned() {
        prefs.extra.insert("smart_collections".into(), sc);
    }
    Ok(changed)
}

pub(crate) fn mark_owner_smart_synced_for_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
    settled: &crate::prefs::Prefs,
) -> Result<(), ApiError> {
    let owner_norm = owner
        .map(|k| crate::sync::raw_key(k).to_string())
        .or_else(|| current_owner_key_lib(lib));
    let (mut st, _) = load_and_reconcile_owner_lib(lib, owner_norm.as_deref())?;
    let val = serde_json::to_value(settled)
        .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let still_needed = pm_pubky::smart_prefs::merge_smart_map(
        pm_pubky::smart_prefs::SmartStoreMut {
            items: &mut st.items,
            deleted: &mut st.deleted,
            extra: &mut st.extra,
        },
        &val,
    )
    .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e))?;
    st.pending = still_needed.into_iter().map(|(id, _)| id).collect();
    st.needs_full = false;
    for (id, item) in &st.items {
        let existing = load_row_lib(lib, id)?;
        if existing.is_none() {
            let feed = st.feeds.get(id).cloned();
            store_smart_row_lib(lib, &from_stored_smart(item.clone(), feed))?;
        }
        st.adopted.insert(id.clone());
    }
    save_owner_state_lib(lib, owner_norm.as_deref(), &st)
}

/// Retry any deleted smart collection feeds still queued in `GONE_FEEDS_KEY` for `sync`.
pub(crate) async fn retry_gone_feeds_for(s: &NodeState, sync: Option<&Arc<crate::sync::PubkySync>>) {
    let Some(sync) = sync else {
        return;
    };
    if sync.is_retired() {
        return;
    }
    let owner = crate::sync::raw_key(sync.z32()).to_string();
    let pending = {
        let lib = s.library.lock().expect("library poisoned");
        match gone_lib(&lib, Some(&owner)) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(error = %e.message, "skipping smart feed cleanup on unreadable queue");
                return;
            }
        }
    };
    if pending.is_empty() {
        return;
    }
    for f in pending {
        if sync.is_retired() {
            return;
        }
        if crate::smart_network::delete_feed_with(Some(sync), &f)
            .await
            .is_ok()
        {
            let lib = s.library.lock().expect("library poisoned");
            if let Err(e) = edit_gone_lib(&lib, Some(&owner), |v| v.retain(|g| g.id != f.id)) {
                tracing::warn!(error = %e.message, "keeping the music feeds left to delete");
            }
        }
    }
}

/// Retry any deleted smart collection feeds still queued in `GONE_FEEDS_KEY`.
pub(crate) async fn retry_gone_feeds(s: &NodeState) {
    let sync = s.sync_handle();
    retry_gone_feeds_for(s, sync.as_ref()).await;
}

/// `GET /v1/smart`.
pub(crate) async fn list(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
) -> Result<Response, ApiError> {
    if let Some(key) = listener_key(&caller)? {
        let (items, smart_needs_connect) = crate::personal_smart::list(&s, key).await?;
        let mut resp = Json(items).into_response();
        if smart_needs_connect {
            resp.headers_mut().insert(
                axum::http::HeaderName::from_static("x-smart-needs-connect"),
                axum::http::HeaderValue::from_static("1"),
            );
        }
        return Ok(resp);
    }
    let bound = OwnerContext::capture(&s);
    if let Some(ref sync) = bound.sync {
        crate::prefs::settle_owner_if_signed_in_for(&s, sync).await;
    } else {
        sweep_gone(&s, &bound);
    }
    Ok(Json(load_all_for(&s, &bound)?).into_response())
}

#[derive(Debug, Deserialize)]
pub struct SaveSmart {
    pub name: String,
    #[serde(flatten)]
    pub rules: Rules,
}

/// `POST /v1/smart {name, rules, matches, sort, limit}`.
pub(crate) async fn create(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Json(b): Json<SaveSmart>,
) -> Result<Response, ApiError> {
    if let Some(key) = listener_key(&caller)? {
        return crate::personal_smart::create(&s, key, b).await;
    }
    check(&b.rules)?;
    let name = b.name.trim().chars().take(100).collect::<String>();
    if name.is_empty() {
        return Err(ApiError::bad_request("Give it a name"));
    }
    let bound = OwnerContext::capture(&s);
    sweep_gone(&s, &bound);
    let mut p = SmartPlaylist {
        id: crate::tidal::random_urlsafe(9),
        name,
        rules: b.rules,
        feed: None,
    };
    sync_feed(&s, &bound, &mut p).await?;
    if let Err(e) = record_owner_upsert(&s, &bound, None, &p, None) {
        // Not kept here: its new feed would point at nothing
        if let Some(f) = p.feed {
            forget_feed(&s, &bound, f).await;
        }
        return Err(e);
    }
    if p.rules.reach != "suggested" {
        if let Some(ref sync) = bound.sync {
            crate::prefs::settle_owner_if_signed_in_for(&s, sync).await;
        }
    }
    Ok(Json(p).into_response())
}

/// With tags from the network the smart playlist is also a music feed on the homeserver; back to
/// `me` or `suggested` its feed is detached and deleted after the local change is saved.
async fn sync_feed(
    s: &Arc<NodeState>,
    bound: &OwnerContext,
    p: &mut SmartPlaylist,
) -> Result<Option<crate::smart_network::FeedRef>, ApiError> {
    if !matches!(p.rules.reach.as_str(), "me" | "suggested") {
        let f = crate::smart_network::save_feed_for(s, bound.sync.as_ref(), p)
            .await
            .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e))?;
        p.feed = Some(f);
        crate::test_hooks::pause(|| format!("smart.sync_feed:{}", bound.owner.as_deref().unwrap_or("")))
            .await;
        Ok(None)
    } else if let Some(f) = p.feed.take() {
        crate::test_hooks::pause(|| format!("smart.sync_feed:{}", bound.owner.as_deref().unwrap_or("")))
            .await;
        Ok(Some(f))
    } else {
        Ok(None)
    }
}

/// Deletes a feed already queued in [`GONE_FEEDS_KEY`] under `bound.owner` after the local
/// mutation succeeded, removing it from the queue once the homeserver delete succeeds.
async fn delete_queued_feed(s: &NodeState, bound: &OwnerContext, f: &crate::smart_network::FeedRef) {
    if let Err(e) = crate::smart_network::delete_feed_with(bound.sync.as_ref(), f).await {
        tracing::warn!(error = %e, "removing a smart playlist's music feed; tried again later");
        return;
    }
    let lib = s.library.lock().expect("library poisoned");
    if let Err(e) = edit_gone_lib(&lib, bound.owner.as_deref(), |v| v.retain(|g| g.id != f.id)) {
        tracing::warn!(error = %e.message, "keeping the music feeds left to delete");
    }
}

/// Deletes a newly created feed whose local save failed; if the homeserver delete fails, queues it
/// in [`GONE_FEEDS_KEY`] under `bound.owner` to try again.
async fn forget_feed(s: &NodeState, bound: &OwnerContext, f: crate::smart_network::FeedRef) {
    if let Err(e) = crate::smart_network::delete_feed_with(bound.sync.as_ref(), &f).await {
        tracing::warn!(error = %e, "removing a smart playlist's music feed; tried again later");
        let lib = s.library.lock().expect("library poisoned");
        if let Err(e) = queue_gone_feed_lib(&lib, bound.owner.as_deref(), f) {
            tracing::warn!(error = %e.message, "keeping the music feeds left to delete");
        }
    }
}

/// Tries the feeds left to delete again, in the background (a delete that still fails stays).
fn sweep_gone(s: &Arc<NodeState>, bound: &OwnerContext) {
    let Some(sync) = bound.sync.clone() else {
        return;
    };
    if sync.is_retired() {
        return;
    }
    let pending = {
        let lib = s.library.lock().expect("library poisoned");
        match gone_lib(&lib, bound.owner.as_deref()) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(error = %e.message, "skipping smart feed cleanup on unreadable queue");
                return;
            }
        }
    };
    if pending.is_empty() {
        return;
    }
    let s = s.clone();
    let owner = bound.owner.clone();
    tokio::spawn(async move {
        for f in pending {
            if sync.is_retired() {
                return;
            }
            if crate::smart_network::delete_feed_with(Some(&sync), &f)
                .await
                .is_ok()
            {
                let lib = s.library.lock().expect("library poisoned");
                if let Err(e) = edit_gone_lib(&lib, owner.as_deref(), |v| v.retain(|g| g.id != f.id)) {
                    tracing::warn!(error = %e.message, "keeping the music feeds left to delete");
                }
            }
        }
    });
}

/// `GET /v1/smart/{id}`: the saved collection and its rules (no evaluation).
pub(crate) async fn get(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if let Some(key) = listener_key(&caller)? {
        return crate::personal_smart::get(&s, key, &id).await;
    }
    let bound = OwnerContext::capture(&s);
    if let Some(ref sync) = bound.sync {
        crate::prefs::settle_owner_if_signed_in_for(&s, sync).await;
    } else {
        sweep_gone(&s, &bound);
    }
    Ok(Json(load_for(&s, &bound, &id)?).into_response())
}

/// `PUT /v1/smart/{id}`.
pub(crate) async fn update(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Json(b): Json<SaveSmart>,
) -> Result<Response, ApiError> {
    if let Some(key) = listener_key(&caller)? {
        return crate::personal_smart::update(&s, key, &id, b).await;
    }
    check(&b.rules)?;
    let name = b.name.trim().chars().take(100).collect::<String>();
    if name.is_empty() {
        return Err(ApiError::bad_request("Give it a name"));
    }
    let bound = OwnerContext::capture(&s);
    sweep_gone(&s, &bound);
    let mut p = load_for(&s, &bound, &id)?;
    let prev_reach = p.rules.reach.clone();
    let had_feed = p.feed.is_some();
    p.name = name;
    p.rules = b.rules;
    let dropped_feed = sync_feed(&s, &bound, &mut p).await?;
    if let Err(e) = record_owner_upsert(&s, &bound, Some(&prev_reach), &p, dropped_feed.as_ref()) {
        // A feed written just now (the old one keeps its id, so the stored playlist names it)
        if let Some(f) = p.feed.filter(|_| !had_feed) {
            forget_feed(&s, &bound, f).await;
        }
        return Err(e);
    }
    if let Some(ref f) = dropped_feed {
        delete_queued_feed(&s, &bound, f).await;
    }
    if prev_reach != "suggested" || p.rules.reach != "suggested" {
        if let Some(ref sync) = bound.sync {
            crate::prefs::settle_owner_if_signed_in_for(&s, sync).await;
        }
    }
    if prev_reach != "suggested" && p.rules.reach == "suggested" {
        if let Some(sync) = bound.sync.clone() {
            if !sync.is_retired() {
                let st = s.clone();
                tokio::spawn(async move {
                    let _ = sync.backup_settings(&st).await;
                });
            }
        }
    }
    Ok(Json(p).into_response())
}

/// `DELETE /v1/smart/{id}`.
pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if let Some(key) = listener_key(&caller)? {
        return crate::personal_smart::delete(&s, key, &id).await;
    }
    let bound = OwnerContext::capture(&s);
    sweep_gone(&s, &bound);
    let p = load_for(&s, &bound, &id)?;
    crate::test_hooks::pause(|| {
        format!(
            "smart.delete_before_save:{}",
            bound.owner.as_deref().unwrap_or("")
        )
    })
    .await;
    let (needs_push, removed_feed) = record_owner_delete(&s, &bound, &p)?;
    if let Some(ref f) = removed_feed {
        delete_queued_feed(&s, &bound, f).await;
    }
    if needs_push {
        if let Some(ref sync) = bound.sync {
            crate::prefs::settle_owner_if_signed_in_for(&s, sync).await;
        }
    }
    Ok(Json(serde_json::json!({ "deleted": id })).into_response())
}

#[derive(Debug, Deserialize)]
pub struct PinSong {
    pub uri: String,
}

pub(crate) fn load_playlist(s: &NodeState, id: &str) -> Result<SmartPlaylist, ApiError> {
    let bound = OwnerContext::capture(s);
    load_for(s, &bound, id)
}

pub(crate) async fn evaluate_playlist_pool_for(
    s: &Arc<NodeState>,
    caller: &Caller,
    r: &Rules,
) -> Result<SmartResult, ApiError> {
    Ok(evaluate_pool_for(s, caller, r).await?.0)
}

/// `POST /v1/smart/{id}/pin { uri }`: pin one song into a smart collection locally (never
/// adds to or publishes any homeserver feed on its own).
pub(crate) async fn pin(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<PinSong>,
) -> Result<Response, ApiError> {
    if let Some(key) = listener_key(&caller)? {
        return crate::personal_smart::pin(&s, key, &id, &body.uri).await;
    }
    let uri = body.uri.trim();
    if uri.is_empty() {
        return Err(ApiError::bad_request("uri is required"));
    }
    let bound = OwnerContext::capture(&s);
    let mut p = load_for(&s, &bound, &id)?;
    let key = norm_url(uri);
    if !p.rules.pinned.iter().any(|u| norm_url(u) == key) {
        p.rules.pinned.push(uri.to_string());
    }
    p.rules = normalize_rules(p.rules).map_err(ApiError::bad_request)?;
    let prev_reach = p.rules.reach.clone();
    record_owner_upsert(&s, &bound, Some(&prev_reach), &p, None)?;
    if p.rules.reach != "suggested" {
        if let Some(ref sync) = bound.sync {
            crate::prefs::settle_owner_if_signed_in_for(&s, sync).await;
        }
    }
    Ok(Json(p).into_response())
}

/// `GET /v1/smart/{id}/tracks`: its songs right now.
pub(crate) async fn tracks(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let p = if let Some(key) = listener_key(&caller)? {
        match crate::personal_smart::load_for_eval(&s, key, &id).await? {
            Ok(p) => p,
            Err(resp) => return Ok(resp),
        }
    } else {
        let bound = OwnerContext::capture(&s);
        if let Some(ref sync) = bound.sync {
            crate::prefs::settle_owner_if_signed_in_for(&s, sync).await;
        }
        load_for(&s, &bound, &id)?
    };
    if !pm_pubky::smart_rules::is_known_reach(&p.rules.reach) {
        return Ok(Json(serde_json::json!({
            "playlist": p,
            "matched": 0,
            "tracks": [],
            "items": [],
            "unchecked": 0,
            "network": [],
            "network_note": "This version of Odeion can\u{2019}t fill collections with that choice yet.",
        }))
        .into_response());
    }
    check(&p.rules)?;
    let (r, _) = evaluate_pool_for(&s, &caller, &p.rules).await?;
    let mut body = serde_json::json!({
        "playlist": p,
        "matched": r.matched,
        "tracks": r.tracks,
        "items": r.items,
        "unchecked": r.unchecked,
        "network": r.network,
        "network_note": r.network_note,
    });
    if r.identity_pending {
        body["identity_pending"] = serde_json::json!(true);
    }
    Ok(Json(body).into_response())
}

/// `POST /v1/smart/preview {rules, matches, sort, limit}`: what the rules pick, while editing.
pub(crate) async fn preview(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Json(r): Json<Rules>,
) -> ApiResult<SmartResult> {
    let _ = listener_key(&caller)?;
    check(&r)?;
    let (out, _) = evaluate_pool_for(&s, &caller, &r).await?;
    Ok(Json(out))
}

/// `POST /v1/smart/{id}/play {zone, replace}`: resolve each song via the caller's play order and
/// queue it into the zone.
pub(crate) async fn play(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<PlayPlaylist>,
) -> Result<Response, ApiError> {
    let listener = listener_key(&caller)?.map(str::to_string);
    if listener.is_some() && !crate::accounts::may_use_zone(&s, &caller, &body.zone) {
        return Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            "the owner has not opened that zone to listeners",
        ));
    }
    let zone = s
        .zones
        .get(&pm_zones::ZoneId::new(&body.zone))
        .ok_or_else(|| ApiError::not_found(format!("no zone {}", body.zone)))?;
    let p = if let Some(ref key) = listener {
        match crate::personal_smart::load_for_eval(&s, key, &id).await? {
            Ok(p) => p,
            Err(resp) => return Ok(resp),
        }
    } else {
        let bound = OwnerContext::capture(&s);
        load_for(&s, &bound, &id)?
    };
    if !pm_pubky::smart_rules::is_known_reach(&p.rules.reach) {
        return Err(ApiError::bad_request(
            "This version of Odeion can\u{2019}t fill collections with that choice yet.",
        ));
    }
    check(&p.rules)?;
    let (res, queues) = evaluate_pool_for(&s, &caller, &p.rules).await?;
    let mut items = Vec::new();
    let mut missing = Vec::new();
    for (it, q) in res.items.iter().zip(queues) {
        match q {
            Some(mut qi) => {
                if let Some(ref k) = listener {
                    qi.by = Some(k.clone());
                }
                items.push(qi);
            }
            None => missing.push(it.uri.clone()),
        }
    }
    if items.is_empty() {
        return Err(ApiError::new(
            axum::http::StatusCode::UNPROCESSABLE_ENTITY,
            "None of these songs can play here right now",
        ));
    }
    let replace = body.replace.unwrap_or(true);
    crate::queue_room(&zone, items.len(), replace)?;
    let queued = items.len();
    crate::listens::zone_changed_by(&s, &body.zone, listener.is_none());
    crate::playlists::queue_into(&zone, items, body.replace).await;
    Ok(Json(PlayedPlaylist { queued, missing }).into_response())
}

fn saved_hit_url(src: &str, hit: &pm_sources::types::SourceHit) -> String {
    if !hit.url.trim().is_empty() {
        return hit.url.clone();
    }
    let raw_id = hit.id.strip_prefix("track:").unwrap_or(&hit.id);
    match src {
        "tidal" => format!("https://tidal.com/track/{raw_id}"),
        "qobuz" => format!("https://open.qobuz.com/track/{raw_id}"),
        _ => String::new(),
    }
}

fn service_version(u: &str) -> Option<pm_sources::types::Version> {
    let l = crate::discover::service_link(u, true)?;
    (l.kind == "track").then(|| pm_sources::types::Version {
        source: l.service.to_string(),
        id: format!("{}:{}", l.kind, l.id),
        label: service_label(l.service),
        url: u.to_string(),
        uri: crate::discover::playable_uri(u),
        page: None,
        ..Default::default()
    })
}

fn library_track_id_of(u: &str) -> Option<i64> {
    u.trim()
        .strip_prefix("library:track:")
        .and_then(|s| s.parse::<i64>().ok())
}

#[derive(Default)]
struct IdentityEnv {
    identities: HashMap<String, crate::song_identity::CachedLinkIdentity>,
    multi_isrcs: HashSet<String>,
}

fn source_meta_for_uri(
    u: &str,
    ident: Option<&crate::song_identity::CachedLinkIdentity>,
    d: Option<&DiscoverItem>,
) -> Option<pm_model::SourceMeta> {
    let l = crate::discover::service_link(u, true)?;
    let meta = ident.and_then(|i| i.meta.as_ref());
    Some(pm_model::SourceMeta {
        service: l.service.to_string(),
        name: service_label(l.service),
        url: Some(l.url.clone()),
        label: service_label(l.service),
        mode: "full".into(),
        available: true,
        stream_uri: crate::discover::playable_uri(&l.url),
        track_id: None,
        title: d
            .and_then(|x| x.title.clone())
            .or_else(|| meta.and_then(|m| m.title.clone())),
        artist: d
            .and_then(|x| x.artist.clone())
            .or_else(|| meta.and_then(|m| m.artist.clone())),
        album: d
            .and_then(|x| x.album.clone())
            .or_else(|| meta.and_then(|m| m.album.clone())),
        album_id: d
            .and_then(|x| x.album_id.clone())
            .or_else(|| meta.and_then(|m| m.album_id.clone())),
        image: d
            .and_then(|x| x.image.clone())
            .or_else(|| meta.and_then(|m| m.image.clone())),
        duration_ms: meta.and_then(|m| m.duration_ms),
        year: None,
    })
}

fn apply_identity_keys(env: &IdentityEnv, u: &str, keys: &mut Vec<String>) -> bool {
    let Some(ident) = env.identities.get(&norm_url(u)) else {
        return false;
    };
    let mut multi = false;
    if let Some(isrc) = &ident.isrc {
        let norm = norm_isrc(isrc);
        if !norm.is_empty() {
            let k = format!("isrc:{norm}");
            if !keys.contains(&k) {
                keys.push(k);
            }
            if env.multi_isrcs.contains(&norm) {
                multi = true;
            }
        }
    }
    if ident.ambiguous {
        multi = true;
    }
    if !multi {
        if let Some(mbid) = &ident.mbid {
            let k = format!("mb:{}", mbid.to_lowercase());
            if !keys.contains(&k) {
                keys.push(k);
            }
        }
    } else {
        keys.retain(|k| !k.starts_with("mb:"));
    }
    multi
}

#[allow(clippy::too_many_arguments)]
fn add_non_library_annotations(
    pool: &mut PoolBuilder,
    r: &Rules,
    want_tags: &[String],
    tag_rows: &[pm_library::db::TagRow],
    bookmark_rows: &[pm_library::db::BookmarkRow],
    saved: &[(String, pm_sources::types::SourceHit)],
    network: &[crate::smart_network::NetworkItem],
    described: &HashMap<String, DiscoverItem>,
    env: &IdentityEnv,
    live_ids: &HashSet<i64>,
) {
    let mut user_labels_by_url: HashMap<String, HashSet<String>> = HashMap::new();
    for tr in tag_rows {
        user_labels_by_url
            .entry(norm_url(&tr.uri))
            .or_default()
            .insert(norm_tag(&tr.label));
    }
    let user_can_direct = !want_tags.is_empty() && matches!(r.reach.as_str(), "me" | "all");
    let enrich = |u: &str, e: &mut PoolEntry, keys: &mut Vec<String>| {
        e.push_entry_uri(u);
        let ident = env.identities.get(&norm_url(u));
        let mut multi = apply_identity_keys(env, u, keys);
        let d_opt = described.get(&norm_url(u));
        if let Some(meta) = ident.and_then(|i| i.meta.as_ref()) {
            if e.title.is_none() {
                e.title = meta.title.clone();
            }
            if e.artist.is_none() {
                e.artist = meta.artist.clone();
            }
            if e.album.is_none() {
                e.album = meta.album.clone();
            }
            if e.image.is_none() {
                e.image = meta.image.clone();
            }
            if e.duration_ms.is_none() {
                e.duration_ms = meta.duration_ms;
            }
        }
        if let Some(sm) = source_meta_for_uri(u, ident, d_opt) {
            e.push_source_meta(sm);
        }
        if let Some(d) = d_opt {
            if !is_song_kind(&d.kind) {
                return false;
            }
            if let Some(id) = d
                .in_library
                .as_ref()
                .and_then(|t| t.id)
                .map(|i| i.0)
                .filter(|id| live_ids.contains(id))
            {
                keys.push(format!("lib:{id}"));
            }
            for eu in &d.entry_uris {
                if apply_identity_keys(env, eu, keys) {
                    multi = true;
                }
            }
            if !multi {
                if let Some(gid) = &d.group_id {
                    keys.push(format!("pg:{gid}"));
                }
                for v in &d.also_on {
                    keys_for_uri(&v.url, keys);
                    if !e.also_on.iter().any(|x| norm_url(&x.url) == norm_url(&v.url)) {
                        e.also_on.push(v.clone());
                    }
                }
            }
            if e.title.is_none() {
                e.title = d.title.clone();
            }
            if e.artist.is_none() {
                e.artist = d.artist.clone();
            }
            if e.album.is_none() {
                e.album = d.album.clone();
            }
            if e.image.is_none() {
                e.image = d.image.clone();
            }
            if e.site.is_none() {
                e.site = d.site.clone();
            }
            if let Some(site) = &d.site {
                e.push_site(site);
            }
            if e.page.is_none() {
                e.page = d.page.clone();
            }
            if e.playable.is_none() {
                e.playable = d.playable.clone();
            }
        }
        true
    };

    for tr in tag_rows {
        if url_is_non_song(&tr.uri) || library_track_id_of(&tr.uri).is_some_and(|id| !live_ids.contains(&id))
        {
            continue;
        }
        let direct_tag_match = user_can_direct
            && user_labels_by_url
                .get(&norm_url(&tr.uri))
                .is_some_and(|ls| !matches_group_tags(ls, want_tags, &r.tags_match).is_empty());
        let mut keys = Vec::new();
        keys_for_uri(&tr.uri, &mut keys);
        let mut entry = PoolEntry {
            track: None,
            uri: tr.uri.clone(),
            sites: Vec::new(),
            title: None,
            artist: None,
            album: None,
            year: None,
            image: None,
            duration_ms: None,
            user_tags: HashSet::from([norm_tag(&tr.label)]),
            network_tags: HashSet::new(),
            suggested_tags: HashSet::new(),
            from_network: false,
            bookmarked: false,
            tagged_by: Vec::new(),
            why: None,
            direct_tag_match,
            plays: (0, 0),
            site: crate::discover::service_link(&tr.uri, true).map(|l| service_label(l.service)),
            page: tr.uri.starts_with("http").then(|| tr.uri.clone()),
            playable: crate::discover::playable_uri(&tr.uri),
            also_on: service_version(&tr.uri).into_iter().collect(),
            ..Default::default()
        };
        if !enrich(&tr.uri, &mut entry, &mut keys) {
            continue;
        }
        if let Some(site) = entry.site.clone() {
            entry.push_site(&site);
        }
        pool.insert(entry, keys);
    }

    for br in bookmark_rows {
        if url_is_non_song(&br.uri) || library_track_id_of(&br.uri).is_some_and(|id| !live_ids.contains(&id))
        {
            continue;
        }
        let mut keys = Vec::new();
        keys_for_uri(&br.uri, &mut keys);
        let mut entry = PoolEntry {
            track: None,
            uri: br.uri.clone(),
            sites: Vec::new(),
            title: None,
            artist: None,
            album: None,
            year: None,
            image: None,
            duration_ms: None,
            user_tags: HashSet::new(),
            network_tags: HashSet::new(),
            suggested_tags: HashSet::new(),
            from_network: false,
            bookmarked: true,
            tagged_by: Vec::new(),
            why: None,
            direct_tag_match: false,
            plays: (0, 0),
            site: crate::discover::service_link(&br.uri, false).map(|l| service_label(l.service)),
            page: br.uri.starts_with("http").then(|| br.uri.clone()),
            playable: crate::discover::playable_uri(&br.uri),
            also_on: service_version(&br.uri).into_iter().collect(),
            ..Default::default()
        };
        if !enrich(&br.uri, &mut entry, &mut keys) {
            continue;
        }
        if let Some(site) = entry.site.clone() {
            entry.push_site(&site);
        }
        pool.insert(entry, keys);
    }

    for (src, hit) in saved {
        if !is_song_kind(&hit.kind) && hit.uri.is_none() {
            continue;
        }
        let url = saved_hit_url(src, hit);
        if url.is_empty() && hit.uri.is_none() {
            continue;
        }
        let mut keys = Vec::new();
        if let Some(id) = hit.library_track_id.filter(|id| live_ids.contains(id)) {
            keys.push(format!("lib:{id}"));
        }
        if let Some(isrc) = &hit.isrc {
            let norm = norm_isrc(isrc);
            if !norm.is_empty() {
                keys.push(format!("isrc:{norm}"));
            }
        }
        if !url.is_empty() {
            keys_for_uri(&url, &mut keys);
        }
        let svc_name = service_label(src);
        let ver = (!url.is_empty()).then(|| pm_sources::types::Version {
            source: src.clone(),
            id: hit.id.clone(),
            label: format!("{svc_name} saved"),
            url: url.clone(),
            uri: hit.uri.clone(),
            page: None,
            ..Default::default()
        });
        let mut entry = PoolEntry {
            track: None,
            uri: if !url.is_empty() {
                url.clone()
            } else {
                hit.uri.clone().unwrap_or_default()
            },
            sites: vec![svc_name.clone()],
            title: (!hit.title.is_empty()).then(|| hit.title.clone()),
            artist: hit.creator.clone(),
            album: None,
            year: hit.year,
            image: hit.image.clone(),
            duration_ms: hit.duration_ms,
            user_tags: HashSet::new(),
            network_tags: HashSet::new(),
            suggested_tags: HashSet::new(),
            from_network: false,
            bookmarked: true,
            tagged_by: Vec::new(),
            why: None,
            direct_tag_match: false,
            plays: (0, 0),
            site: Some(svc_name.clone()),
            page: (!url.is_empty()).then(|| url.clone()),
            playable: hit.uri.clone(),
            also_on: ver.into_iter().collect(),
            ..Default::default()
        };
        if !url.is_empty() {
            entry.push_source_meta(pm_model::SourceMeta {
                service: src.clone(),
                name: svc_name,
                url: Some(url.clone()),
                label: entry.site.clone().unwrap_or_else(|| src.clone()),
                mode: "full".into(),
                available: true,
                stream_uri: hit.uri.clone(),
                track_id: hit.library_track_id,
                title: entry.title.clone(),
                artist: entry.artist.clone(),
                album: None,
                album_id: None,
                image: entry.image.clone(),
                duration_ms: entry.duration_ms,
                year: entry.year,
            });
            if !enrich(&url, &mut entry, &mut keys) {
                continue;
            }
        }
        if let Some(isrc) = &hit.isrc {
            let norm = norm_isrc(isrc);
            if env.multi_isrcs.contains(&norm) {
                keys.retain(|k| !k.starts_with("mb:"));
            }
        }
        pool.insert(entry, keys);
    }

    for net in network {
        if !is_song_kind(&net.kind) {
            continue;
        }
        let mut keys = Vec::new();
        keys_for_uri(&net.uri, &mut keys);
        if let Some(p) = &net.page {
            keys_for_uri(p, &mut keys);
        }
        let mut ntags = HashSet::new();
        for tb in &net.tagged_by {
            for l in &tb.labels {
                ntags.insert(norm_tag(l));
            }
        }
        let mut sites = Vec::new();
        if let Some(site) = &net.site {
            sites.push(site.clone());
        }
        let direct_tag_match = !want_tags.is_empty()
            && (!matches_group_tags(&ntags, want_tags, &r.tags_match).is_empty()
                || (net.tagged_by.is_empty() && (r.tags_match == "all" || want_tags.len() == 1)));
        let mut entry = PoolEntry {
            track: None,
            uri: net.uri.clone(),
            sites,
            title: net.title.clone(),
            artist: net.artist.clone(),
            album: None,
            year: None,
            image: net.image.clone(),
            duration_ms: None,
            user_tags: HashSet::new(),
            network_tags: ntags,
            suggested_tags: HashSet::new(),
            from_network: true,
            bookmarked: false,
            tagged_by: net.tagged_by.clone(),
            why: None,
            direct_tag_match,
            plays: (0, 0),
            site: net.site.clone(),
            page: net.page.clone(),
            playable: crate::discover::playable_uri(&net.uri),
            also_on: service_version(&net.uri)
                .into_iter()
                .chain(
                    net.page
                        .as_deref()
                        .filter(|p| norm_url(p) != norm_url(&net.uri))
                        .and_then(service_version),
                )
                .collect(),
            ..Default::default()
        };
        if !enrich(&net.uri, &mut entry, &mut keys) {
            continue;
        }
        if let Some(p) = &net.page {
            if norm_url(p) != norm_url(&net.uri) {
                let _ = enrich(p, &mut entry, &mut keys);
            }
        }
        pool.insert(entry, keys);
    }
}

fn entry_to_item(
    e: &PoolEntry,
    acc: &crate::discover::ServiceAccess,
    order: &[String],
    index: usize,
) -> (SmartItem, Option<pm_zones::QueueItem>) {
    let di = DiscoverItem {
        uri: e.uri.clone(),
        title: e.title.clone(),
        artist: e.artist.clone(),
        album: e.album.clone(),
        description: None,
        image: e.image.clone(),
        taggers: (!e.tagged_by.is_empty()).then_some(e.tagged_by.len() as u32),
        in_library: e.track.clone(),
        kind: "track".into(),
        site: e.site.clone(),
        pinakes_id: None,
        group_size: None,
        group_id: None,
        playable: e.playable.clone(),
        also_on: e.also_on.clone(),
        page: e.page.clone(),
        plays_from: None,
        connect: Vec::new(),
        entry_uris: e.entry_uris.clone(),
        sources: e.source_metas.clone(),
        versions: 0,
        suggested: (!e.suggested_tags.is_empty() && e.user_tags.is_empty() && e.network_tags.is_empty())
            .then(|| {
                e.suggested_tags
                    .iter()
                    .map(|l| format!("#{l}"))
                    .collect::<Vec<_>>()
                    .join(" ")
            }),
        ..Default::default()
    };
    let pi = pm_pubky::PlaylistItem {
        uri: e.uri.clone(),
        added_at: 0,
        source: None,
    };
    let resolved = crate::play_from::resolve_item(acc, order, index, &pi, e.track.clone(), &di);
    let queue = resolved
        .queue
        .or_else(|| e.track.as_ref().and_then(crate::sources::NodeSources::item_for));
    let win_meta = resolved.view.plays_from.as_ref().and_then(|pf| {
        e.source_metas
            .iter()
            .find(|m| m.service == pf.service && (pf.url.is_none() || m.url == pf.url))
            .or_else(|| e.source_metas.iter().find(|m| m.service == pf.service))
    });
    let mut tags: Vec<String> = e.user_tags.iter().chain(e.network_tags.iter()).cloned().collect();
    tags.sort();
    tags.dedup();
    let mut suggested: Vec<String> = e.suggested_tags.iter().cloned().collect();
    suggested.sort();
    suggested.dedup();
    let mut entry_uris = e.entry_uris.clone();
    if let Some(u) = e
        .track
        .as_ref()
        .and_then(|t| t.publishable_uri())
        .map(|u| u.to_url())
    {
        if !entry_uris.contains(&u) {
            entry_uris.push(u);
        }
    }
    entry_uris.sort();
    entry_uris.dedup();
    let item = SmartItem {
        uri: win_meta
            .and_then(|m| m.url.clone())
            .unwrap_or_else(|| e.uri.clone()),
        title: win_meta
            .and_then(|m| m.title.clone())
            .or_else(|| e.title.clone())
            .or(resolved.view.title),
        artist: win_meta
            .and_then(|m| m.artist.clone())
            .or_else(|| e.artist.clone())
            .or(resolved.view.artist),
        album: win_meta.and_then(|m| m.album.clone()).or_else(|| e.album.clone()),
        year: win_meta.and_then(|m| m.year).or(e.year),
        image: win_meta
            .and_then(|m| m.image.clone())
            .or_else(|| e.image.clone())
            .or(resolved.view.image),
        duration_ms: win_meta
            .and_then(|m| m.duration_ms)
            .or(e.duration_ms)
            .or(resolved.view.duration_ms),
        track: e.track.clone(),
        track_id: resolved
            .view
            .track_id
            .or_else(|| e.track.as_ref().and_then(|t| t.id.map(|i| i.0))),
        stream_uri: resolved.view.stream_uri,
        plays_from: resolved.view.plays_from,
        sources: resolved.view.sources,
        reason: resolved.view.reason,
        connect: resolved.view.connect,
        sites: e.sites.clone(),
        tags,
        suggested,
        tagged_by: e.tagged_by.clone(),
        why: e.why.clone(),
        site: win_meta.map(|m| m.name.clone()).or_else(|| e.site.clone()),
        page: win_meta
            .and_then(|m| m.url.clone())
            .or_else(|| e.page.clone())
            .or(resolved.view.page),
        entry_uris,
    };
    (item, queue)
}

fn join_notes(a: Option<String>, b: Vec<String>) -> Option<String> {
    let mut parts: Vec<String> = a.into_iter().chain(b).filter(|s| !s.trim().is_empty()).collect();
    parts.dedup();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GroupKind {
    Album,
    Artist,
}

impl GroupKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Album => "album",
            Self::Artist => "artist",
        }
    }
}

fn group_kind_of_uri(u: &str) -> Option<GroupKind> {
    if u.starts_with("library:album:") {
        return Some(GroupKind::Album);
    }
    if u.starts_with("library:artist:") {
        return Some(GroupKind::Artist);
    }
    if let Ok(mu) = MusicUri::parse(u) {
        return match mu {
            MusicUri::Release { .. } | MusicUri::ReleaseGroup { .. } => Some(GroupKind::Album),
            MusicUri::Artist { .. } => Some(GroupKind::Artist),
            MusicUri::Service(ref l) => match l.kind {
                pm_model::ServiceLinkKind::Album => Some(GroupKind::Album),
                pm_model::ServiceLinkKind::Artist => Some(GroupKind::Artist),
                _ => None,
            },
            MusicUri::Recording { .. } | MusicUri::Isrc { .. } => None,
        };
    }
    crate::discover::service_link(u, true).and_then(|l| match l.kind {
        "album" => Some(GroupKind::Album),
        "artist" => Some(GroupKind::Artist),
        _ => None,
    })
}

fn matches_group_tags(labels: &HashSet<String>, want_tags: &[String], tags_match: &str) -> Vec<String> {
    let mut matched: Vec<String> = want_tags
        .iter()
        .filter(|w| labels.contains(*w))
        .cloned()
        .collect();
    matched.sort();
    matched.dedup();
    let ok = if tags_match == "all" {
        !want_tags.is_empty() && matched.len() == want_tags.len()
    } else {
        !matched.is_empty()
    };
    if ok {
        matched
    } else {
        Vec::new()
    }
}

struct LibGroupAnn {
    is_album: bool,
    user_tags: HashSet<String>,
    network_tags: HashSet<String>,
    tagged_by: Vec<crate::smart_network::Tagger>,
    from_network: bool,
    why: String,
}

#[derive(Clone)]
struct GroupServiceTrack {
    uri: String,
    title: String,
    artist: Option<String>,
    album: Option<String>,
    year: Option<i32>,
    image: Option<String>,
    duration_ms: Option<u64>,
    isrc: Option<String>,
    playable: Option<String>,
    site: String,
    page: Option<String>,
    version: Option<pm_sources::types::Version>,
}

type GroupCacheKey = (String, String, String, String, String);
type GroupCacheMap = HashMap<GroupCacheKey, (std::time::Instant, Option<Vec<GroupServiceTrack>>)>;

fn group_svc_cache() -> &'static std::sync::Mutex<GroupCacheMap> {
    static C: std::sync::OnceLock<std::sync::Mutex<GroupCacheMap>> = std::sync::OnceLock::new();
    C.get_or_init(Default::default)
}

#[cfg(test)]
pub(crate) fn clear_group_cache() {
    group_svc_cache().lock().expect("group cache").clear();
}

fn group_svc_lock(svc: &str) -> &'static tokio::sync::Mutex<()> {
    static TIDAL: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    static QOBUZ: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    if svc == "tidal" {
        TIDAL.get_or_init(|| tokio::sync::Mutex::new(()))
    } else {
        QOBUZ.get_or_init(|| tokio::sync::Mutex::new(()))
    }
}

fn tracks_from_source_item(svc: &str, it: pm_sources::types::SourceItem) -> Vec<GroupServiceTrack> {
    let site = service_label(svc);
    let album_title = (!it.title.trim().is_empty()).then_some(it.title);
    it.tracks
        .into_iter()
        .take(GROUP_TRACK_CAP)
        .filter_map(|t| {
            let page = crate::discover::page_of_queue_uri(&t.url);
            let uri = page.clone().unwrap_or_else(|| t.url.clone());
            if uri.is_empty() {
                return None;
            }
            let version = Some(pm_sources::types::Version {
                source: svc.to_string(),
                id: t.url.clone(),
                label: site.clone(),
                url: uri.clone(),
                uri: Some(t.url.clone()),
                page: page.clone(),
                ..Default::default()
            });
            Some(GroupServiceTrack {
                uri,
                title: t.title,
                artist: t.artist.or_else(|| it.creator.clone()),
                album: album_title.clone(),
                year: it.year,
                image: it.image.clone(),
                duration_ms: t.duration_ms,
                isrc: None,
                playable: Some(t.url),
                site: site.clone(),
                page,
                version,
            })
        })
        .collect()
}

fn tracks_from_source_hits(svc: &str, hits: Vec<pm_sources::types::SourceHit>) -> Vec<GroupServiceTrack> {
    let site = service_label(svc);
    hits.into_iter()
        .take(GROUP_TRACK_CAP)
        .filter_map(|h| {
            let page = h
                .uri
                .as_deref()
                .and_then(crate::discover::page_of_queue_uri)
                .or_else(|| (!h.url.trim().is_empty()).then(|| h.url.clone()));
            let uri = page.clone().or_else(|| h.uri.clone()).unwrap_or_default();
            if uri.is_empty() {
                return None;
            }
            let version = Some(pm_sources::types::Version {
                source: svc.to_string(),
                id: h.id.clone(),
                label: site.clone(),
                url: uri.clone(),
                uri: h.uri.clone(),
                page: page.clone(),
                ..Default::default()
            });
            Some(GroupServiceTrack {
                uri,
                title: h.title,
                artist: h.creator,
                album: None,
                year: h.year,
                image: h.image,
                duration_ms: h.duration_ms,
                isrc: h.isrc,
                playable: h.uri,
                site: site.clone(),
                page,
                version,
            })
        })
        .collect()
}

async fn cached_service_group_tracks(
    s: &Arc<NodeState>,
    who: &crate::accounts::Who,
    svc: &str,
    kind: GroupKind,
    sid: &str,
    deadline: tokio::time::Instant,
) -> Option<Vec<GroupServiceTrack>> {
    const TTL: std::time::Duration = std::time::Duration::from_secs(86_400);
    const FAIL_TTL: std::time::Duration = std::time::Duration::from_secs(60);

    if !s.source_enabled(svc) {
        return None;
    }
    let account = tokio::time::timeout_at(deadline, crate::service_library::signed_in_account(s, who, svc))
        .await
        .ok()
        .flatten()?;

    let key: GroupCacheKey = (
        svc.to_string(),
        who.tag(),
        account,
        kind.as_str().to_string(),
        sid.to_string(),
    );
    let check_cache = |k: &GroupCacheKey| -> Option<Option<Vec<GroupServiceTrack>>> {
        let guard = group_svc_cache().lock().expect("group cache");
        match guard.get(k) {
            Some((at, Some(list))) if at.elapsed() < TTL => Some(Some(list.clone())),
            Some((at, None)) if at.elapsed() < FAIL_TTL => Some(None),
            _ => None,
        }
    };
    if let Some(hit) = check_cache(&key) {
        return hit;
    }

    let Ok(_turn) = tokio::time::timeout_at(deadline, group_svc_lock(svc).lock()).await else {
        return None;
    };
    if let Some(hit) = check_cache(&key) {
        return hit;
    }

    let call_timeout = std::time::Duration::from_secs(3);
    let until = deadline.min(tokio::time::Instant::now() + call_timeout);
    let fetched: Option<Vec<GroupServiceTrack>> = match (svc, kind) {
        ("tidal", GroupKind::Album) => {
            if crate::tidal::load_user(s, who).is_some() {
                use crate::streaming::StreamingService;
                tokio::time::timeout_at(until, crate::tidal::Tidal.item(s, &format!("album:{sid}")))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .map(|it| tracks_from_source_item("tidal", it))
            } else if let Some(sess) = crate::tidal_unofficial::session_of(s, who).await {
                let v1 = crate::tidal::endpoints(s).v1_base;
                tokio::time::timeout_at(
                    until,
                    pm_sources::tidal::catalog::album_tracks_capped(
                        &s.http_client(),
                        &v1,
                        &sess,
                        sid,
                        GROUP_TRACK_CAP,
                    ),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .map(|it| tracks_from_source_item("tidal", it))
            } else {
                None
            }
        }
        ("tidal", GroupKind::Artist) => {
            if crate::tidal::load_user(s, who).is_some() {
                tokio::time::timeout_at(until, crate::tidal::artist_top_tracks(s, sid, GROUP_TRACK_CAP))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .map(|hits| tracks_from_source_hits("tidal", hits))
            } else if let Some(sess) = crate::tidal_unofficial::session_of(s, who).await {
                let v1 = crate::tidal::endpoints(s).v1_base;
                tokio::time::timeout_at(
                    until,
                    pm_sources::tidal::catalog::artist_top_tracks_with_release_fallback(
                        &s.http_client(),
                        &v1,
                        &sess,
                        sid,
                        GROUP_TRACK_CAP,
                    ),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .map(|hits| tracks_from_source_hits("tidal", hits))
            } else {
                None
            }
        }
        ("qobuz", GroupKind::Album) => match crate::qobuz::ready(s, who) {
            Ok((app, sess)) => tokio::time::timeout_at(
                until,
                pm_sources::qobuz::item(&s.http_client(), &app, &sess.token, &format!("album:{sid}")),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .map(|it| tracks_from_source_item("qobuz", it)),
            Err(_) => None,
        },
        ("qobuz", GroupKind::Artist) => match crate::qobuz::ready(s, who) {
            Ok((app, sess)) => tokio::time::timeout_at(
                until,
                pm_sources::qobuz::artist_top_tracks(
                    &s.http_client(),
                    &app,
                    &sess.token,
                    sid,
                    GROUP_TRACK_CAP,
                ),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .map(|hits| tracks_from_source_hits("qobuz", hits)),
            Err(_) => None,
        },
        _ => None,
    };

    {
        let mut cache = group_svc_cache().lock().expect("group cache");
        if cache.len() > 500 {
            cache.retain(|_, (at, v)| match v {
                Some(_) => at.elapsed() < TTL,
                None => at.elapsed() < FAIL_TTL,
            });
        }
        cache.insert(key, (std::time::Instant::now(), fetched.clone()));
    }
    fetched
}

async fn expand_tagged_groups(
    s: &Arc<NodeState>,
    r: &Rules,
    want_tags: &[String],
    tag_rows: &[pm_library::db::TagRow],
    network: &[crate::smart_network::NetworkItem],
    described: &HashMap<String, DiscoverItem>,
) -> (HashMap<i64, LibGroupAnn>, Vec<(PoolEntry, Vec<String>)>) {
    struct TaggedGroup {
        kind: GroupKind,
        uri: String,
        user_labels: HashSet<String>,
        network_labels: HashSet<String>,
        matched_labels: Vec<String>,
        tagged_by: Vec<crate::smart_network::Tagger>,
        from_network: bool,
        also_on: Vec<String>,
    }

    let mut groups: Vec<TaggedGroup> = Vec::new();
    let mut by_key: HashMap<String, usize> = HashMap::new();

    if matches!(r.reach.as_str(), "me" | "all") {
        let mut own_by_uri: HashMap<String, (GroupKind, String, HashSet<String>)> = HashMap::new();
        for tr in tag_rows {
            let Some(kind) = group_kind_of_uri(&tr.uri) else {
                continue;
            };
            let enabled = match kind {
                GroupKind::Album => r.tag_albums,
                GroupKind::Artist => r.tag_artists,
            };
            if !enabled {
                continue;
            }
            let key = norm_url(&tr.uri);
            let ent = own_by_uri
                .entry(key)
                .or_insert_with(|| (kind, tr.uri.clone(), HashSet::new()));
            ent.2.insert(norm_tag(&tr.label));
        }
        for (key, (kind, uri, labels)) in own_by_uri {
            let matched = matches_group_tags(&labels, want_tags, &r.tags_match);
            if r.reach == "me" && matched.is_empty() {
                continue;
            }
            let idx = groups.len();
            groups.push(TaggedGroup {
                kind,
                uri,
                user_labels: labels,
                network_labels: HashSet::new(),
                matched_labels: matched,
                tagged_by: Vec::new(),
                from_network: false,
                also_on: Vec::new(),
            });
            by_key.insert(key, idx);
        }
    }

    if r.reach != "me" {
        for net in network {
            let kind = match net.kind.as_str() {
                "album" if r.tag_albums => GroupKind::Album,
                "artist" if r.tag_artists => GroupKind::Artist,
                _ => continue,
            };
            let mut nlabels = HashSet::new();
            for tb in &net.tagged_by {
                for l in &tb.labels {
                    nlabels.insert(norm_tag(l));
                }
            }
            let mut also_on: Vec<String> = net.also_on.iter().map(|v| v.url.clone()).collect();
            if let Some(p) = &net.page {
                also_on.push(p.clone());
            }
            let key = norm_url(&net.uri);
            if let Some(&idx) = by_key.get(&key) {
                let g = &mut groups[idx];
                g.from_network = true;
                g.network_labels.extend(nlabels);
                g.tagged_by.extend(net.tagged_by.iter().cloned());
                g.also_on.extend(also_on);
                let mut combined = g.user_labels.clone();
                combined.extend(g.network_labels.iter().cloned());
                g.matched_labels = matches_group_tags(&combined, want_tags, &r.tags_match);
                if g.matched_labels.is_empty() && net.tagged_by.is_empty() {
                    g.matched_labels = if r.tags_match == "all" || want_tags.len() == 1 {
                        want_tags.to_vec()
                    } else {
                        Vec::new()
                    };
                }
            } else {
                let mut matched = matches_group_tags(&nlabels, want_tags, &r.tags_match);
                if matched.is_empty()
                    && net.tagged_by.is_empty()
                    && (r.tags_match == "all" || want_tags.len() == 1)
                {
                    matched = want_tags.to_vec();
                }
                let idx = groups.len();
                groups.push(TaggedGroup {
                    kind,
                    uri: net.uri.clone(),
                    user_labels: HashSet::new(),
                    network_labels: nlabels,
                    matched_labels: matched,
                    tagged_by: net.tagged_by.clone(),
                    from_network: true,
                    also_on,
                });
                by_key.insert(key, idx);
            }
        }
    }

    groups.retain(|g| {
        if g.from_network {
            true
        } else {
            let mut combined = g.user_labels.clone();
            combined.extend(g.network_labels.iter().cloned());
            !matches_group_tags(&combined, want_tags, &r.tags_match).is_empty()
        }
    });
    if groups.is_empty() {
        return (HashMap::new(), Vec::new());
    }

    let mut lib_anns: HashMap<i64, LibGroupAnn> = HashMap::new();
    let mut need_svc: Vec<usize> = Vec::new();
    {
        let lib = s.library.lock().expect("library poisoned");
        for (idx, g) in groups.iter().enumerate() {
            let desc = described.get(&norm_url(&g.uri));
            let mut candidate_uris = Vec::with_capacity(2 + g.also_on.len());
            candidate_uris.push(g.uri.as_str());
            for u in &g.also_on {
                candidate_uris.push(u.as_str());
            }
            if let Some(d) = desc {
                for v in &d.also_on {
                    candidate_uris.push(v.url.as_str());
                }
            }
            let tracks: Vec<Track> = match g.kind {
                GroupKind::Album => {
                    let mut album_id = g
                        .uri
                        .strip_prefix("library:album:")
                        .and_then(|s| s.parse::<i64>().ok());
                    if album_id.is_none() {
                        album_id = desc
                            .and_then(|d| d.in_library.as_ref())
                            .and_then(|t| t.album.as_ref())
                            .and_then(|a| a.id);
                    }
                    if album_id.is_none() {
                        for u in &candidate_uris {
                            if let Ok(mu) = MusicUri::parse(u) {
                                album_id = match mu {
                                    MusicUri::Release { mbid } => lib
                                        .album_by_release_mbid(mbid)
                                        .ok()
                                        .flatten()
                                        .and_then(|a| a.id)
                                        .or_else(|| lib.album_id_by_agreed_release(mbid).ok().flatten()),
                                    MusicUri::ReleaseGroup { mbid } => lib
                                        .album_by_release_group_mbid(mbid)
                                        .ok()
                                        .flatten()
                                        .and_then(|a| a.id),
                                    _ => None,
                                };
                                if album_id.is_some() {
                                    break;
                                }
                            }
                        }
                    }
                    album_id
                        .and_then(|aid| lib.album_tracks(aid).ok())
                        .unwrap_or_default()
                        .into_iter()
                        .take(GROUP_TRACK_CAP)
                        .collect()
                }
                GroupKind::Artist => {
                    let mut artist_id = g
                        .uri
                        .strip_prefix("library:artist:")
                        .and_then(|s| s.parse::<i64>().ok());
                    if artist_id.is_none() {
                        for u in &candidate_uris {
                            if let Ok(MusicUri::Artist { mbid }) = MusicUri::parse(u) {
                                artist_id = lib.artist_by_mbid(mbid).ok().flatten().map(|a| a.id);
                                if artist_id.is_some() {
                                    break;
                                }
                            }
                        }
                    }
                    if artist_id.is_none() {
                        artist_id = desc
                            .and_then(|d| d.in_library.as_ref())
                            .and_then(|t| t.artists.first())
                            .and_then(|a| a.id);
                    }
                    artist_id
                        .and_then(|aid| lib.artist_tracks(aid).ok())
                        .unwrap_or_default()
                        .into_iter()
                        .take(GROUP_TRACK_CAP)
                        .collect()
                }
            };
            if !tracks.is_empty() {
                let tagger_refs: Vec<(Option<&str>, &str, &[String])> = g
                    .tagged_by
                    .iter()
                    .map(|tb| (tb.name.as_deref(), tb.key.as_str(), tb.labels.as_slice()))
                    .collect();
                let why =
                    format_group_reason(g.kind.as_str(), &g.matched_labels, &tagger_refs, g.from_network);
                let is_album = g.kind == GroupKind::Album;
                for t in tracks {
                    let Some(tid) = t.id.map(|i| i.0) else {
                        continue;
                    };
                    match lib_anns.get_mut(&tid) {
                        Some(cur) => {
                            cur.user_tags.extend(g.user_labels.iter().cloned());
                            cur.network_tags.extend(g.network_labels.iter().cloned());
                            cur.from_network |= g.from_network;
                            for tb in &g.tagged_by {
                                if !cur.tagged_by.iter().any(|x| x.key == tb.key) {
                                    cur.tagged_by.push(tb.clone());
                                }
                            }
                            if is_album && !cur.is_album {
                                cur.is_album = true;
                                cur.why = why.clone();
                            }
                        }
                        None => {
                            lib_anns.insert(
                                tid,
                                LibGroupAnn {
                                    is_album,
                                    user_tags: g.user_labels.clone(),
                                    network_tags: g.network_labels.clone(),
                                    tagged_by: g.tagged_by.clone(),
                                    from_network: g.from_network,
                                    why: why.clone(),
                                },
                            );
                        }
                    }
                }
            } else {
                need_svc.push(idx);
            }
        }
    }

    let mut svc_entries: Vec<(PoolEntry, Vec<String>)> = Vec::new();
    if !need_svc.is_empty() && r.seeds.is_empty() {
        let who = crate::accounts::asking();
        let order = {
            let lib = s.library.lock().expect("library poisoned");
            crate::play_from::global_order(&lib)
        };
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
        for idx in need_svc {
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            let g = &groups[idx];
            let desc = described.get(&norm_url(&g.uri));
            let mut links = Vec::new();
            if let Some(l) = crate::discover::service_link(&g.uri, true) {
                if matches!(l.service, "tidal" | "qobuz") {
                    links.push((l.service, l.id));
                }
            }
            for u in &g.also_on {
                if let Some(l) = crate::discover::service_link(u, true) {
                    if matches!(l.service, "tidal" | "qobuz")
                        && !links.iter().any(|(sv, id)| *sv == l.service && *id == l.id)
                    {
                        links.push((l.service, l.id));
                    }
                }
            }
            if let Some(d) = desc {
                for v in &d.also_on {
                    if let Some(l) = crate::discover::service_link(&v.url, true) {
                        if matches!(l.service, "tidal" | "qobuz")
                            && !links.iter().any(|(sv, id)| *sv == l.service && *id == l.id)
                        {
                            links.push((l.service, l.id));
                        }
                    }
                }
            }
            links.sort_by_key(|(svc, _)| order.iter().position(|o| o == svc).unwrap_or(order.len()));
            for (svc, sid) in links {
                if let Some(tracks) = cached_service_group_tracks(s, &who, svc, g.kind, &sid, deadline).await
                {
                    if !tracks.is_empty() {
                        let tagger_refs: Vec<(Option<&str>, &str, &[String])> = g
                            .tagged_by
                            .iter()
                            .map(|tb| (tb.name.as_deref(), tb.key.as_str(), tb.labels.as_slice()))
                            .collect();
                        let why = format_group_reason(
                            g.kind.as_str(),
                            &g.matched_labels,
                            &tagger_refs,
                            g.from_network,
                        );
                        for tr in tracks.into_iter().take(GROUP_TRACK_CAP) {
                            let mut keys = Vec::new();
                            keys_for_uri(&tr.uri, &mut keys);
                            if let Some(isrc) = &tr.isrc {
                                let norm = norm_isrc(isrc);
                                if !norm.is_empty() {
                                    keys.push(format!("isrc:{norm}"));
                                }
                            }
                            let entry = PoolEntry {
                                track: None,
                                uri: tr.uri,
                                sites: vec![tr.site.clone()],
                                title: Some(tr.title),
                                artist: tr.artist,
                                album: tr.album,
                                year: tr.year,
                                image: tr.image,
                                duration_ms: tr.duration_ms,
                                user_tags: g.user_labels.clone(),
                                network_tags: g.network_labels.clone(),
                                suggested_tags: HashSet::new(),
                                from_network: g.from_network,
                                bookmarked: false,
                                tagged_by: g.tagged_by.clone(),
                                why: Some(why.clone()),
                                direct_tag_match: false,
                                plays: (0, 0),
                                site: Some(tr.site),
                                page: tr.page,
                                playable: tr.playable,
                                also_on: tr.version.into_iter().collect(),
                                ..Default::default()
                            };
                            svc_entries.push((entry, keys));
                        }
                        break;
                    }
                }
            }
        }
    }

    (lib_anns, svc_entries)
}

#[cfg(test)]
async fn evaluate_pool(
    s: &Arc<NodeState>,
    r: &Rules,
) -> Result<(SmartResult, Vec<Option<pm_zones::QueueItem>>), ApiError> {
    let caller = match crate::accounts::asking() {
        Who::Listener(key) | Who::ListenerOnNode(key) => Caller {
            role: crate::accounts::Role::Listener,
            key: Some(key),
        },
        Who::Owner | Who::Nobody => Caller {
            role: crate::accounts::Role::Owner,
            key: None,
        },
    };
    evaluate_pool_inner(s, &caller, r).await
}

async fn evaluate_pool_for(
    s: &Arc<NodeState>,
    caller: &Caller,
    r: &Rules,
) -> Result<(SmartResult, Vec<Option<pm_zones::QueueItem>>), ApiError> {
    let who = match Who::of(caller) {
        w @ Who::Listener(_) => w.resolved(&s.library.lock().expect("library poisoned")),
        w => w,
    };
    crate::accounts::ASKING
        .scope(who, evaluate_pool_inner(s, caller, r))
        .await
}

async fn evaluate_pool_inner(
    s: &Arc<NodeState>,
    caller: &Caller,
    r: &Rules,
) -> Result<(SmartResult, Vec<Option<pm_zones::QueueItem>>), ApiError> {
    let net_res = crate::smart_network::network(s, r).await;
    let (mut network, net_note) = match net_res {
        Ok(ans) => (ans.items, ans.note),
        Err(no) => (no.last_known, Some(no.note)),
    };

    if r.rules.is_empty() && r.seeds.is_empty() && r.tags.is_empty() && r.pinned.is_empty() {
        return Ok((
            SmartResult {
                matched: 0,
                tracks: Vec::new(),
                items: Vec::new(),
                unchecked: 0,
                identity_pending: false,
                network: Vec::new(),
                network_note: None,
            },
            Vec::new(),
        ));
    }

    let listener = listener_key(caller)?.map(str::to_string);
    let is_owner = listener.is_none();
    let (listener_tags, listener_bookmarks) = if let Some(ref key) = listener {
        let tags = crate::personal_tags::all_tags(s, key).await?;
        let (bms, _) = crate::personal::bookmark_uris(s, key).await?;
        (Some(tags), Some(bms))
    } else {
        (None, None)
    };

    let (tag_rows, pending_tags, bookmark_rows, seed_lib_tracks, pool_facts) = {
        let lib = s.library.lock().expect("library poisoned");
        let (f, tag_rows, pending, bookmark_rows) = if listener.is_some() {
            let bms = listener_bookmarks.unwrap_or_default();
            let track_bms = crate::bookmarks::join_track_ids(&lib, &bms)?;
            let f = Facts {
                bookmarks: track_bms,
                plays: HashMap::new(),
                has_play_stats: false,
                now: pm_library::db::now_unix(),
            };
            let t_rows: Vec<pm_library::db::TagRow> = listener_tags
                .unwrap_or_default()
                .into_iter()
                .map(|t| pm_library::db::TagRow {
                    id: String::new(),
                    uri: t.uri,
                    label: t.label,
                    created_at: t.created_at,
                    synced_at: None,
                    deleted: false,
                })
                .collect();
            let b_rows: Vec<pm_library::db::BookmarkRow> = bms
                .into_iter()
                .map(|uri| pm_library::db::BookmarkRow {
                    id: String::new(),
                    uri,
                    created_at: 0,
                    synced_at: None,
                    deleted: false,
                })
                .collect();
            (f, t_rows, HashMap::new(), b_rows)
        } else {
            (
                facts(&lib)?,
                lib.list_tags(None)?,
                crate::tags::pending_labels(&lib),
                lib.list_bookmarks()?,
            )
        };
        let seed_pool = if r.seeds.is_empty() {
            None
        } else {
            let st = seed_tracks(&lib, &r.seeds)?;
            let per_seed = (r.limit.clamp(1, 1000) * 2 / st.len().max(1)).clamp(5, 200);
            let mut seen: HashSet<i64> = HashSet::new();
            let mut out = Vec::new();
            for t in &st {
                if let Some(id) = t.id.map(|i| i.0) {
                    if seen.insert(id) {
                        out.push(t.clone());
                    }
                }
            }
            let exclude_ids: Vec<pm_model::TrackId> = st.iter().filter_map(|t| t.id).collect();
            for seed in &st {
                for t in lib.similar_tracks(seed, &exclude_ids, per_seed)? {
                    if let Some(id) = t.id.map(|i| i.0) {
                        if seen.insert(id) {
                            out.push(t);
                        }
                    }
                }
            }
            Some(out)
        };
        (tag_rows, pending, bookmark_rows, seed_pool, f)
    };

    let want_tags: Vec<String> = {
        let mut seen = HashSet::new();
        r.tags
            .iter()
            .map(|t| norm_tag(t))
            .filter(|t| !t.is_empty() && seen.insert(t.clone()))
            .collect()
    };
    let excl_artists: HashSet<String> = r
        .exclude
        .artists
        .iter()
        .map(|a| a.trim().to_lowercase())
        .filter(|a| !a.is_empty())
        .collect();
    let uses_network = !matches!(r.reach.as_str(), "me" | "suggested");
    let (suggested_by_track, suggested_wanted, suggested_by_uri) =
        if r.reach == "suggested" && !want_tags.is_empty() {
            let lib_arc = s.library.clone();
            let want_tags_c = want_tags.clone();
            let match_all = r.tags_match == "all";
            tokio::task::spawn_blocking(move || -> Result<_, ApiError> {
                let lib = lib_arc.lock().expect("library poisoned");
                if !crate::suggested_tags::enabled(&lib) {
                    return Ok((HashMap::new(), Vec::new(), HashMap::new()));
                }
                let tr: HashMap<i64, HashSet<String>> = lib
                    .search_tracks_by_suggested_tags(&want_tags_c, match_all, usize::MAX)?
                    .into_iter()
                    .map(|(tid, lbls)| (tid, lbls.into_iter().collect()))
                    .collect();
                let wanted: Vec<_> = lib
                    .search_wanted_uris_by_suggested_tags(&want_tags_c, match_all, is_owner, is_owner)?
                    .into_iter()
                    .map(|wm| {
                        let name = crate::discover::kept_name(&lib, &wm);
                        (wm, name)
                    })
                    .collect();
                let by_uri: HashMap<String, HashSet<String>> = wanted
                    .iter()
                    .map(|(wm, _)| (norm_url(&wm.uri), wm.labels.iter().cloned().collect()))
                    .collect();
                Ok((tr, wanted, by_uri))
            })
            .await
            .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??
        } else {
            (HashMap::new(), Vec::new(), HashMap::new())
        };
    let needs_external = r.seeds.is_empty()
        && (!want_tags.is_empty()
            || uses_network
            || r.rules.iter().any(|rule| {
                matches!(
                    rule.field.as_str(),
                    "tag" | "bookmark" | "favourite" | "artist" | "year"
                )
            }));

    let saved_res = if needs_external {
        crate::service_library::saved_tracks(s).await
    } else {
        crate::service_library::SavedTracks {
            items: Vec::new(),
            notes: Vec::new(),
        }
    };
    let saved = saved_res.items;
    let network_note = join_notes(net_note, saved_res.notes);

    let want_tag_set: HashSet<&str> = want_tags.iter().map(String::as_str).collect();
    let rule_tag_set: HashSet<String> = r
        .rules
        .iter()
        .filter(|rule| rule.field == "tag")
        .map(|rule| norm_tag(rule.value.as_str().unwrap_or_default()))
        .filter(|t| !t.is_empty())
        .collect();
    let want_tag_row = |tr: &pm_library::db::TagRow| {
        let l = norm_tag(&tr.label);
        if !want_tag_set.is_empty() {
            want_tag_set.contains(l.as_str())
        } else if !rule_tag_set.is_empty() {
            rule_tag_set.contains(&l)
        } else {
            true
        }
    };

    // Only URIs that came from public network search results may ask Pinakes; what a person
    // tagged, bookmarked, pinned, or saved stays local and only reads previously cached facts.
    let public_net_norms: HashSet<String> = network.iter().map(|n| norm_url(&n.uri)).collect();
    let mut described: HashMap<String, DiscoverItem> = if uses_network && !network.is_empty() {
        let mut describe_candidates: Vec<String> = Vec::new();
        let mut seen_cand: HashSet<String> = HashSet::new();
        for n in &network {
            if !n.uri.is_empty() && seen_cand.insert(norm_url(&n.uri)) {
                describe_candidates.push(n.uri.clone());
            }
        }
        if describe_candidates.is_empty() {
            HashMap::new()
        } else {
            let res = crate::discover::describe_pinakes_cached(
                s,
                &describe_candidates,
                std::time::Duration::from_secs(4),
            )
            .await;
            let mut map = HashMap::new();
            for (u, d) in res {
                map.insert(norm_url(&u), d.clone());
                map.insert(norm_url(&d.uri), d);
            }
            map
        }
    } else {
        HashMap::new()
    };
    if needs_external {
        // Names the node wrote down before (a bookmark or a tag holds only the address)
        let mut uris: Vec<&str> = tag_rows
            .iter()
            .filter(|tr| {
                want_tag_row(tr)
                    && (!url_is_non_song(&tr.uri)
                        || group_kind_of_uri(&tr.uri).is_some_and(|k| match k {
                            GroupKind::Album => r.tag_albums,
                            GroupKind::Artist => r.tag_artists,
                        }))
            })
            .map(|tr| tr.uri.as_str())
            .chain(bookmark_rows.iter().map(|br| br.uri.as_str()))
            .filter(|u| u.starts_with("http"))
            .collect();
        uris.sort_unstable();
        uris.dedup();
        uris.truncate(5000);
        if !uris.is_empty() {
            let lib = s.library.lock().expect("library poisoned");
            for (u, d) in crate::discover::described_before(&lib, &uris) {
                described.entry(norm_url(&u)).or_insert(d);
            }
        }
    }

    let mut ident_env = IdentityEnv::default();
    let mut public_uris: Vec<String> = Vec::new();
    let mut private_uris: Vec<String> = Vec::new();
    {
        let lib = s.library.lock().expect("library poisoned");
        let mut net_raw: Vec<String> = Vec::new();
        for net in &network {
            if is_song_kind(&net.kind) {
                net_raw.push(net.uri.clone());
                if let Some(p) = &net.page {
                    net_raw.push(p.clone());
                }
            }
        }
        let mut priv_raw: Vec<String> = Vec::new();
        for tr in &tag_rows {
            if !url_is_non_song(&tr.uri) && tr.uri.starts_with("http") {
                priv_raw.push(tr.uri.clone());
            }
        }
        for br in &bookmark_rows {
            if !url_is_non_song(&br.uri) && br.uri.starts_with("http") {
                priv_raw.push(br.uri.clone());
            }
        }
        for u in &r.pinned {
            if u.starts_with("http") {
                priv_raw.push(u.clone());
            }
        }
        for (src, hit) in &saved {
            let url = saved_hit_url(src, hit);
            if !url.is_empty() {
                priv_raw.push(url);
            }
            if let Some(isrc) = &hit.isrc {
                let norm = norm_isrc(isrc);
                if crate::song_identity::is_multi_recording_isrc(&lib, &norm) {
                    ident_env.multi_isrcs.insert(norm);
                }
            }
        }
        for (wm, _) in &suggested_wanted {
            if wm.uri.starts_with("http") {
                priv_raw.push(wm.uri.clone());
            }
        }
        let mut record_ident = |u: &str| {
            let nu = norm_url(u);
            if !ident_env.identities.contains_key(&nu) {
                let ident = crate::song_identity::cached_link_identity(&lib, u);
                if let Some(i) = &ident.isrc {
                    if crate::song_identity::is_multi_recording_isrc(&lib, i) {
                        ident_env.multi_isrcs.insert(i.clone());
                    }
                }
                ident_env.identities.insert(nu.clone(), ident);
            }
            nu
        };
        let mut public_seen: HashSet<String> = HashSet::new();
        for u in net_raw {
            let nu = record_ident(&u);
            if public_seen.insert(nu) && !public_uris.contains(&u) {
                public_uris.push(u);
            }
        }
        let mut private_seen: HashSet<String> = HashSet::new();
        for u in priv_raw {
            let nu = record_ident(&u);
            // Keep Pinakes disabled for personal URIs that were not already returned as public cards.
            if !public_seen.contains(&nu) && private_seen.insert(nu) && !private_uris.contains(&u) {
                private_uris.push(u);
            }
        }
    }
    let public_pending =
        !public_uris.is_empty() && crate::song_identity::schedule_missing(s, public_uris, true);
    let private_pending =
        !private_uris.is_empty() && crate::song_identity::schedule_missing(s, private_uris, false);
    let identity_pending = public_pending || private_pending;

    let (lib_group_anns, svc_group_entries) =
        if (r.tag_albums || r.tag_artists) && !want_tags.is_empty() && r.reach != "suggested" {
            expand_tagged_groups(s, r, &want_tags, &tag_rows, &network, &described).await
        } else {
            (HashMap::new(), Vec::new())
        };

    let mut lib_tags_by_id: HashMap<i64, HashSet<String>> = HashMap::new();
    for tr in &tag_rows {
        if let Some(id) = library_track_id_of(&tr.uri) {
            lib_tags_by_id.entry(id).or_default().insert(norm_tag(&tr.label));
        }
    }
    for (id, lbls) in &pending_tags {
        let entry = lib_tags_by_id.entry(*id).or_default();
        entry.extend(lbls.iter().map(|l| norm_tag(l)));
    }

    let make_lib_entry = |t: Track, described: &HashMap<String, DiscoverItem>| {
        let id = t.id.map(|i| i.0).unwrap_or_default();
        let mut keys = track_keys(&t);
        if let Some(isrc) = &t.isrc {
            let norm = norm_isrc(&isrc.to_string());
            if ident_env.multi_isrcs.contains(&norm) {
                // Keep explicit local recording tag only if NOT just via ISRC.
            }
        }
        let uri = t
            .publishable_uri()
            .map(|u| u.to_url())
            .unwrap_or_else(|| format!("library:track:{id}"));
        let multi = apply_identity_keys(&ident_env, &uri, &mut keys);
        if !multi {
            if let Some(gid) = described.get(&norm_url(&uri)).and_then(|d| d.group_id.as_ref()) {
                keys.push(format!("pg:{gid}"));
            }
        }
        let plays = pool_facts.plays.get(&id).copied().unwrap_or((0, 0));
        let mut utags = lib_tags_by_id.get(&id).cloned().unwrap_or_default();
        let direct_tag_match = !want_tags.is_empty()
            && matches!(r.reach.as_str(), "me" | "all")
            && !matches_group_tags(&utags, &want_tags, &r.tags_match).is_empty();
        let mut ntags = HashSet::new();
        let mut tagged_by = Vec::new();
        let mut from_network = false;
        let mut why = None;
        if let Some(ann) = lib_group_anns.get(&id) {
            utags.extend(ann.user_tags.iter().cloned());
            ntags.extend(ann.network_tags.iter().cloned());
            from_network = ann.from_network;
            if !direct_tag_match {
                tagged_by = ann.tagged_by.clone();
                why = Some(ann.why.clone());
            }
        }
        let stags = suggested_by_track
            .get(&id)
            .cloned()
            .or_else(|| suggested_by_uri.get(&norm_url(&uri)).cloned())
            .unwrap_or_default();
        let entry = PoolEntry {
            track: Some(t),
            uri,
            sites: vec!["Library".into()],
            title: None,
            artist: None,
            album: None,
            year: None,
            image: None,
            duration_ms: None,
            user_tags: utags,
            network_tags: ntags,
            suggested_tags: stags,
            from_network,
            bookmarked: pool_facts.bookmarks.contains(&id),
            tagged_by,
            why,
            direct_tag_match,
            plays,
            site: None,
            page: None,
            playable: None,
            also_on: Vec::new(),
            ..Default::default()
        };
        (entry, keys)
    };

    let mut pool = PoolBuilder::new();
    if let Some(tracks) = seed_lib_tracks {
        let seed_ids: HashSet<i64> = tracks.iter().filter_map(|t| t.id.map(|i| i.0)).collect();
        for t in tracks {
            let (entry, keys) = make_lib_entry(t, &described);
            pool.insert(entry, keys);
        }
        // Merge matching tags/bookmarks/network hits onto seed entries only.
        for tr in &tag_rows {
            let mut tr_keys = Vec::new();
            keys_for_uri(&tr.uri, &mut tr_keys);
            let _ = apply_identity_keys(&ident_env, &tr.uri, &mut tr_keys);
            let id_hit = library_track_id_of(&tr.uri).is_some_and(|id| seed_ids.contains(&id));
            if id_hit || tr_keys.iter().any(|k| pool.keys.contains_key(k)) {
                add_non_library_annotations(
                    &mut pool,
                    r,
                    &want_tags,
                    std::slice::from_ref(tr),
                    &[],
                    &[],
                    &[],
                    &described,
                    &ident_env,
                    &seed_ids,
                );
            }
        }
        for br in &bookmark_rows {
            let mut br_keys = Vec::new();
            keys_for_uri(&br.uri, &mut br_keys);
            let _ = apply_identity_keys(&ident_env, &br.uri, &mut br_keys);
            let id_hit = library_track_id_of(&br.uri).is_some_and(|id| seed_ids.contains(&id));
            if id_hit || br_keys.iter().any(|k| pool.keys.contains_key(k)) {
                add_non_library_annotations(
                    &mut pool,
                    r,
                    &want_tags,
                    &[],
                    std::slice::from_ref(br),
                    &[],
                    &[],
                    &described,
                    &ident_env,
                    &seed_ids,
                );
            }
        }
        for net in &network {
            let mut n_keys = Vec::new();
            keys_for_uri(&net.uri, &mut n_keys);
            let _ = apply_identity_keys(&ident_env, &net.uri, &mut n_keys);
            if let Some(p) = &net.page {
                keys_for_uri(p, &mut n_keys);
                let _ = apply_identity_keys(&ident_env, p, &mut n_keys);
            }
            if let Some(d) = described.get(&norm_url(&net.uri)) {
                for v in &d.also_on {
                    keys_for_uri(&v.url, &mut n_keys);
                }
                for eu in &d.entry_uris {
                    let _ = apply_identity_keys(&ident_env, eu, &mut n_keys);
                }
            }
            if n_keys.iter().any(|k| pool.keys.contains_key(k)) {
                add_non_library_annotations(
                    &mut pool,
                    r,
                    &want_tags,
                    &[],
                    &[],
                    &[],
                    std::slice::from_ref(net),
                    &described,
                    &ident_env,
                    &seed_ids,
                );
            }
        }
    } else {
        // Read library tracks under a short lock, then assemble the pool outside it.
        let all_tracks = {
            let lib = s.library.lock().expect("library poisoned");
            let mut all = Vec::new();
            let mut after = None;
            loop {
                let page = lib.list_tracks(after, 1000)?;
                if page.is_empty() {
                    break;
                }
                after = page.last().and_then(|t| t.id);
                all.extend(page);
            }
            all
        };
        let live_ids: HashSet<i64> = all_tracks.iter().filter_map(|t| t.id.map(|i| i.0)).collect();
        if needs_external {
            add_non_library_annotations(
                &mut pool,
                r,
                &want_tags,
                &tag_rows,
                &bookmark_rows,
                &saved,
                &network,
                &described,
                &ident_env,
                &live_ids,
            );
        }
        for (entry, keys) in svc_group_entries {
            pool.insert(entry, keys);
        }
        for t in all_tracks {
            let (entry, keys) = make_lib_entry(t, &described);
            pool.insert(entry, keys);
        }
        for (wm, name) in suggested_wanted {
            if wm.labels.is_empty() {
                continue;
            }
            let mut keys = Vec::new();
            keys_for_uri(&wm.uri, &mut keys);
            let multi = apply_identity_keys(&ident_env, &wm.uri, &mut keys);
            let wm_multi_isrc = wm
                .isrc
                .as_deref()
                .map(norm_isrc)
                .is_some_and(|n| ident_env.multi_isrcs.contains(&n));
            if !multi && !wm_multi_isrc {
                if let Some(m) = &wm.recording_mbid {
                    let k = format!("mb:{}", m.to_lowercase());
                    if !keys.contains(&k) {
                        keys.push(k);
                    }
                }
            }
            if let Some(i) = &wm.isrc {
                let norm = norm_isrc(i);
                if !norm.is_empty() {
                    let k = format!("isrc:{norm}");
                    if !keys.contains(&k) {
                        keys.push(k);
                    }
                }
            }
            let matched_idx = keys
                .iter()
                .find_map(|k| pool.keys.get(k).and_then(|v| v.first().copied()));
            if let Some(idx) = matched_idx {
                let root = pool.resolve(idx);
                let slot_rec = pool.slots[root].entry.recording.as_deref();
                let compat = match (slot_rec, keys.iter().find_map(|k| k.strip_prefix("mb:"))) {
                    (Some(a), Some(b)) => a == b,
                    _ => true,
                };
                if compat {
                    pool.slots[root].entry.suggested_tags.extend(wm.labels);
                    pool.slots[root].entry.push_entry_uri(&wm.uri);
                    continue;
                }
            }
            if let Some(known) = name.filter(|_| !url_is_non_song(&wm.uri)) {
                let svc_label =
                    crate::discover::service_link(&wm.uri, true).map(|l| service_label(l.service));
                let ident = ident_env.identities.get(&norm_url(&wm.uri));
                let mut sm_vec = Vec::new();
                if let Some(sm) = source_meta_for_uri(&wm.uri, ident, Some(&known)) {
                    sm_vec.push(sm);
                }
                let entry = PoolEntry {
                    track: None,
                    uri: wm.uri.clone(),
                    sites: svc_label.clone().into_iter().collect(),
                    title: known.title,
                    artist: known.artist,
                    album: known.album,
                    year: None,
                    image: known.image,
                    duration_ms: None,
                    user_tags: HashSet::new(),
                    network_tags: HashSet::new(),
                    suggested_tags: wm.labels.into_iter().collect(),
                    from_network: false,
                    bookmarked: false,
                    tagged_by: Vec::new(),
                    why: None,
                    direct_tag_match: true,
                    plays: (0, 0),
                    site: svc_label,
                    page: wm.uri.starts_with("http").then(|| wm.uri.clone()),
                    playable: crate::discover::playable_uri(&wm.uri),
                    also_on: service_version(&wm.uri).into_iter().collect(),
                    entry_uris: vec![wm.uri.clone()],
                    source_metas: sm_vec,
                    ..Default::default()
                };
                pool.insert(entry, keys);
            }
        }
    }

    // Merge songs explicitly pinned into this smart collection (`r.pinned`).
    let mut pinned_track_ids: HashSet<i64> = HashSet::new();
    let mut pinned_norms: HashSet<String> = HashSet::new();
    let mut pin_unmatched_urls: Vec<String> = Vec::new();
    if !r.pinned.is_empty() {
        let pin_lib_tracks = {
            let lib = s.library.lock().expect("library poisoned");
            let mut found = Vec::new();
            for raw in &r.pinned {
                let u = raw.trim();
                if u.is_empty() {
                    continue;
                }
                pinned_norms.insert(norm_url(u));
                if let Some(tid) = u
                    .strip_prefix("track:")
                    .or_else(|| u.strip_prefix("library:track:"))
                    .and_then(|n| n.parse::<i64>().ok())
                {
                    pinned_track_ids.insert(tid);
                    if let Ok(Some(t)) = lib.get_track(pm_model::TrackId(tid)) {
                        found.push(t);
                        continue;
                    }
                }
                if matches!(
                    MusicUri::parse(u),
                    Ok(MusicUri::Recording { .. } | MusicUri::Isrc { .. } | MusicUri::Service(_))
                ) {
                    let ts = crate::song_identity::matching_library_tracks(&lib, u, None);
                    if !ts.is_empty() {
                        for t in ts {
                            if let Some(id) = t.id.map(|i| i.0) {
                                pinned_track_ids.insert(id);
                            }
                            found.push(t);
                        }
                        continue;
                    }
                }
                if u.starts_with("http") {
                    pin_unmatched_urls.push(u.to_string());
                }
            }
            found
        };
        for t in pin_lib_tracks {
            let (entry, keys) = make_lib_entry(t, &described);
            pool.insert(entry, keys);
        }
        if !pin_unmatched_urls.is_empty() {
            let (pin_public, pin_private): (Vec<String>, Vec<String>) = pin_unmatched_urls
                .iter()
                .cloned()
                .partition(|u| public_net_norms.contains(&norm_url(u)));
            let mut by_u: HashMap<String, DiscoverItem> = HashMap::new();
            if !pin_public.is_empty() {
                for d in crate::discover::describe_uris(s, &pin_public).await {
                    by_u.insert(norm_url(&d.uri), d);
                }
            }
            if !pin_private.is_empty() {
                for d in crate::discover::describe_uris_no_pinakes(s, &pin_private).await {
                    by_u.insert(norm_url(&d.uri), d);
                }
            }
            for u in pin_unmatched_urls {
                let d = by_u.get(&norm_url(&u));
                let link = crate::discover::service_link(&u, true);
                let svc_label = d
                    .and_then(|x| x.site.clone())
                    .or_else(|| link.as_ref().map(|l| service_label(l.service)));
                let ident = ident_env.identities.get(&norm_url(&u));
                let mut keys = Vec::new();
                keys_for_uri(&u, &mut keys);
                let _ = apply_identity_keys(&ident_env, &u, &mut keys);
                let mut sm_vec = Vec::new();
                if let Some(sm) = source_meta_for_uri(&u, ident, d) {
                    sm_vec.push(sm);
                }
                let entry = PoolEntry {
                    track: None,
                    uri: u.clone(),
                    sites: svc_label.clone().into_iter().collect(),
                    title: d
                        .and_then(|x| x.title.clone())
                        .or_else(|| link.as_ref().map(|l| format!("{} · {}", l.service, l.id))),
                    artist: d.and_then(|x| x.artist.clone()),
                    album: d
                        .and_then(|x| x.album.clone())
                        .or_else(|| ident.and_then(|i| i.meta.as_ref().and_then(|m| m.album.clone()))),
                    year: None,
                    image: d.and_then(|x| x.image.clone()),
                    duration_ms: ident.and_then(|i| i.meta.as_ref().and_then(|m| m.duration_ms)),
                    user_tags: HashSet::new(),
                    network_tags: HashSet::new(),
                    suggested_tags: HashSet::new(),
                    from_network: false,
                    bookmarked: false,
                    tagged_by: Vec::new(),
                    why: Some("Pinned to this collection".into()),
                    direct_tag_match: false,
                    plays: (0, 0),
                    site: svc_label,
                    page: Some(u.clone()),
                    playable: crate::discover::playable_uri(&u),
                    also_on: d
                        .map(|x| x.also_on.clone())
                        .unwrap_or_else(|| service_version(&u).into_iter().collect()),
                    entry_uris: vec![u.clone()],
                    source_metas: sm_vec,
                    ..Default::default()
                };
                pool.insert(entry, keys);
            }
        }
    }

    let mut unchecked = 0usize;
    let mut picked: Vec<PoolEntry> = Vec::new();
    for mut entry in pool.finish() {
        let is_pinned = entry
            .track
            .as_ref()
            .and_then(|t| t.id.map(|i| i.0))
            .is_some_and(|id| pinned_track_ids.contains(&id))
            || pinned_norms.contains(&norm_url(&entry.uri))
            || entry
                .page
                .as_deref()
                .is_some_and(|p| pinned_norms.contains(&norm_url(p)))
            || entry
                .entry_uris
                .iter()
                .any(|u| pinned_norms.contains(&norm_url(u)))
            || entry
                .source_metas
                .iter()
                .filter_map(|m| m.url.as_deref())
                .any(|u| pinned_norms.contains(&norm_url(u)));
        if is_pinned {
            if entry.why.is_none() {
                entry.why = Some("Pinned to this collection".into());
            }
            let target = PoolTarget::new(&entry, &pool_facts);
            if !entry_excluded(&r.exclude, &excl_artists, &target, pool_facts.now) {
                picked.push(entry);
            }
            continue;
        }
        if !reach_matches_tags(r, &want_tags, &entry) {
            continue;
        }
        match entry_keeps(r, &excl_artists, &entry, &pool_facts) {
            Check::Yes => picked.push(entry),
            Check::Unknown => unchecked += 1,
            Check::No => {}
        }
    }

    let matched = picked.len();
    match r.sort.as_str() {
        "most_played" => picked.sort_by_key(|e| (std::cmp::Reverse(e.plays.0), e.track.is_none())),
        "least_recent" => picked.sort_by_key(|e| (e.track.is_none(), e.plays.1, e.plays.0)),
        "newest" => picked.sort_by_key(|e| (std::cmp::Reverse(e.year.unwrap_or(0)), e.track.is_none())),
        "title" => picked.sort_by_key(|e| {
            let empty = e.title.as_deref().map(str::trim).is_none_or(str::is_empty);
            (empty, e.title.as_deref().unwrap_or_default().to_lowercase())
        }),
        _ => picked.shuffle(&mut rand::thread_rng()),
    }
    picked.truncate(r.limit.clamp(1, 1000));
    if let Some(min) = r.minutes.filter(|m| *m > 0) {
        let budget = u64::from(min) * 60_000;
        let mut total = 0u64;
        let mut n = 0;
        for e in &picked {
            if total >= budget {
                break;
            }
            total += e.duration_ms.unwrap_or(240_000);
            n += 1;
        }
        picked.truncate(n.max(1));
    }

    if !r.rules.is_empty() || !r.exclude.is_empty() {
        let mut user_tags_by_url: HashMap<String, HashSet<String>> = HashMap::new();
        for tr in &tag_rows {
            user_tags_by_url
                .entry(norm_url(&tr.uri))
                .or_default()
                .insert(norm_tag(&tr.label));
        }
        let user_bookmark_norms: HashSet<String> = bookmark_rows.iter().map(|br| norm_url(&br.uri)).collect();
        let lib = s.library.lock().expect("library poisoned");
        network.retain(|it| {
            let matching_libs = crate::song_identity::matching_library_tracks(&lib, &it.uri, None);
            let utags = user_tags_by_url
                .get(&norm_url(&it.uri))
                .cloned()
                .unwrap_or_default();
            let it_bookmarked = user_bookmark_norms.contains(&norm_url(&it.uri))
                || it
                    .page
                    .as_deref()
                    .is_some_and(|p| user_bookmark_norms.contains(&norm_url(p)));
            if matching_libs.is_empty() {
                network_keeps(r, it, &utags)
            } else {
                matching_libs.into_iter().any(|t| {
                    let mut track_tags = utags.clone();
                    if let Some(id) = t.id.map(|i| i.0) {
                        if let Some(extra) = lib_tags_by_id.get(&id) {
                            track_tags.extend(extra.iter().cloned());
                        }
                    }
                    let e = PoolEntry {
                        track: Some(t),
                        uri: it.uri.clone(),
                        sites: Vec::new(),
                        title: it.title.clone(),
                        artist: it.artist.clone(),
                        album: None,
                        year: None,
                        image: it.image.clone(),
                        duration_ms: None,
                        user_tags: track_tags,
                        network_tags: HashSet::new(),
                        suggested_tags: HashSet::new(),
                        from_network: true,
                        bookmarked: it_bookmarked,
                        tagged_by: it.tagged_by.clone(),
                        why: None,
                        direct_tag_match: true,
                        plays: (0, 0),
                        site: it.site.clone(),
                        page: it.page.clone(),
                        playable: None,
                        also_on: Vec::new(),
                        ..Default::default()
                    };
                    entry_keeps(r, &excl_artists, &e, &pool_facts) == Check::Yes
                })
            }
        });
    }

    let acc = crate::discover::service_access(s);
    let order = {
        let lib = s.library.lock().expect("library poisoned");
        crate::play_from::global_order(&lib)
    };
    let tracks: Vec<Track> = picked.iter().filter_map(|e| e.track.clone()).collect();
    let mut items = Vec::with_capacity(picked.len());
    let mut queues = Vec::with_capacity(picked.len());
    for (idx, e) in picked.iter().enumerate() {
        let (it, q) = entry_to_item(e, &acc, &order, idx);
        items.push(it);
        queues.push(q);
    }

    Ok((
        SmartResult {
            matched,
            tracks,
            items,
            unchecked,
            identity_pending,
            network,
            network_note,
        },
        queues,
    ))
}

/// The rules on a network item the library hasn't got: only what it says itself (its artist)
/// or your own tags can be checked; any other rule or uncheckable exclusion leaves it out rather
/// than guessing it in.
fn network_keeps(r: &Rules, it: &crate::smart_network::NetworkItem, user_tags: &HashSet<String>) -> bool {
    if !r.exclude.genres.is_empty() || r.exclude.played_within_days.is_some() {
        return false;
    }
    let one = |rule: &Rule| match rule.field.as_str() {
        "artist" => {
            let want = text(&rule.value);
            !want.is_empty()
                && it
                    .artist
                    .as_deref()
                    .is_some_and(|a| a.to_lowercase().contains(&want))
        }
        "tag" => {
            let want = norm_tag(rule.value.as_str().unwrap_or_default());
            !want.is_empty() && user_tags.contains(&want)
        }
        _ => false,
    };
    let rules_ok = r.rules.is_empty()
        || if r.matches == "any" {
            r.rules.iter().any(one)
        } else {
            r.rules.iter().all(one)
        };
    let artist_out = it.artist.as_deref().is_some_and(|a| {
        r.exclude
            .artists
            .iter()
            .any(|x| a.to_lowercase() == x.trim().to_lowercase())
    });
    rules_ok && !artist_out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_parse_with_defaults() {
        let r: Rules = serde_json::from_value(
            serde_json::json!({"rules": [{"field": "genre", "op": "contains", "value": "techno"}]}),
        )
        .unwrap();
        assert_eq!(
            (r.matches.as_str(), r.sort.as_str(), r.limit),
            ("all", "random", 100)
        );
        assert!(check(&r).is_ok());
        let bad: Rules =
            serde_json::from_value(serde_json::json!({"rules": [{"field": "mood", "value": "x"}]})).unwrap();
        assert!(check(&bad).is_err());
    }

    #[tokio::test]
    async fn an_album_artist_counts_only_for_left_out_artists() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let lib = s.library.lock().unwrap();
            let mut guest = crate::tests::untagged_track(
                std::path::PathBuf::from("/music/guest.flac"),
                "Guest Track",
                "Guest",
            );
            guest.album = Some(pm_model::Album {
                id: None,
                title: "Comp".into(),
                album_artist: Some("Various Artists".into()),
                year: Some(2020),
                release_mbid: None,
                release_group_mbid: None,
                upc: None,
                total_discs: None,
            });
            lib.upsert_track(&guest).unwrap();

            let mut no_artist = crate::tests::untagged_track(
                std::path::PathBuf::from("/music/noart.flac"),
                "No Artist Track",
                "X",
            );
            no_artist.artists.clear();
            lib.upsert_track(&no_artist).unwrap();
        }

        // 1. "artist contains Various" must NOT match `album_artist`, and empty `artists` must be
        //    "no" rather than counted as "can't be checked" (`unchecked == 0`).
        let r_artist: Rules = serde_json::from_value(serde_json::json!({
            "rules": [{"field": "artist", "op": "contains", "value": "various"}]
        }))
        .unwrap();
        let (res, _) = evaluate_pool(&s, &r_artist).await.unwrap();
        assert_eq!(res.matched, 0, "album_artist must not match artist rule");
        assert_eq!(
            res.unchecked, 0,
            "library track without artists is No, not Unknown"
        );

        // 2. `exclude.artists: ["Various Artists"]` DOES leave out the track via `album_artist`.
        let r_excl: Rules = serde_json::from_value(serde_json::json!({
            "rules": [{"field": "artist", "op": "contains", "value": "guest"}],
            "exclude": {"artists": ["Various Artists"]}
        }))
        .unwrap();
        let (res_excl, _) = evaluate_pool(&s, &r_excl).await.unwrap();
        assert_eq!(res_excl.matched, 0, "album_artist must still exclude the track");

        // 3. Without the exclusion, the track matches by its own artist.
        let r_ok: Rules = serde_json::from_value(serde_json::json!({
            "rules": [{"field": "artist", "op": "contains", "value": "guest"}]
        }))
        .unwrap();
        let (res_ok, _) = evaluate_pool(&s, &r_ok).await.unwrap();
        assert_eq!(res_ok.matched, 1);
    }

    #[tokio::test]
    async fn a_left_out_artist_keeps_songs_without_an_artist_on_the_node() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let lib = s.library.lock().unwrap();
            lib.add_bookmark(
                "0035WKVKQDHBM",
                "https://tidal.com/track/99887766",
                1_792_550_000_000_000,
            )
            .unwrap();
        }
        let r: Rules = serde_json::from_value(serde_json::json!({
            "rules": [{"field": "bookmark", "value": true}],
            "exclude": {"artists": ["Left Out Artist"]}
        }))
        .unwrap();
        let (res, _) = evaluate_pool(&s, &r).await.unwrap();
        assert_eq!(
            res.matched, 1,
            "node keeps bookmarked/tagged song without known artist when artist is excluded"
        );
        assert_eq!(res.unchecked, 0);
    }

    #[tokio::test]
    async fn tag_scopes_keep_saved_collections_compatible_and_expand_albums_and_artists_truthfully() {
        use axum::{
            extract::Query,
            response::IntoResponse,
            routing::{get, post},
            Json, Router,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const STRANGER: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const TIDAL_ALBUM: &str = "https://tidal.com/album/7001";
        const TIDAL_ARTIST: &str = "https://tidal.com/artist/8001";

        let alb_hits = Arc::new(AtomicUsize::new(0));
        let art_hits = Arc::new(AtomicUsize::new(0));
        let mock = Router::new()
            .route(
                "/v1/albums/7001",
                get(|| async {
                    Json(serde_json::json!({
                        "id": 7001,
                        "title": "Deep Dub",
                        "artists": [{"name": "Tidal Creator"}]
                    }))
                }),
            )
            .route(
                "/v1/albums/7001/tracks",
                get({
                    let alb_hits = alb_hits.clone();
                    move || {
                        let alb_hits = alb_hits.clone();
                        async move {
                            alb_hits.fetch_add(1, Ordering::SeqCst);
                            let items: Vec<_> = (1..=25)
                                .map(|n| {
                                    serde_json::json!({
                                        "id": 70_000 + n,
                                        "title": format!("TidalAlb {n}"),
                                        "trackNumber": n,
                                        "duration": 180,
                                        "artists": [{"name": "Tidal Creator"}]
                                    })
                                })
                                .collect();
                            Json(serde_json::json!({"items": items, "totalNumberOfItems": 25}))
                        }
                    }
                }),
            )
            .route(
                "/v1/artists/8001/toptracks",
                get({
                    let art_hits = art_hits.clone();
                    move || {
                        let art_hits = art_hits.clone();
                        async move {
                            art_hits.fetch_add(1, Ordering::SeqCst);
                            let items: Vec<_> = (1..=22)
                                .map(|n| {
                                    serde_json::json!({
                                        "id": 80_000 + n,
                                        "title": format!("TidalArt {n}"),
                                        "duration": 200,
                                        "artists": [{"name": "Tidal Artist"}]
                                    })
                                })
                                .collect();
                            Json(serde_json::json!({"items": items}))
                        }
                    }
                }),
            )
            .route(
                "/v1/search",
                get(|Query(_q): Query<HashMap<String, String>>| async {
                    Json(serde_json::json!({
                        "items": [
                            {
                                "id": "p-alb",
                                "uri": TIDAL_ALBUM,
                                "status": "ok",
                                "type": "MusicAlbum",
                                "name": "Deep Dub",
                                "artist": "Tidal Creator"
                            },
                            {
                                "id": "p-art",
                                "uri": TIDAL_ARTIST,
                                "status": "ok",
                                "type": "MusicGroup",
                                "name": "Tidal Artist"
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let uri = q.get("uri").cloned().unwrap_or_default();
                    Json(serde_json::json!({
                        "resource": {"id": "r1", "uri": uri},
                        "tags": [
                            {"label": "dub", "taggers": [ANA, STRANGER], "taggers_count": 2}
                        ]
                    }))
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|Json(b): Json<serde_json::Value>| async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                    let list: Vec<_> = ids
                        .into_iter()
                        .filter_map(|id| match id.as_str() {
                            ANA => Some(serde_json::json!({
                                "details": {"id": ANA, "name": "Ana", "links": []},
                                "relationship": {"following": true, "followed_by": false}
                            })),
                            STRANGER => Some(serde_json::json!({
                                "details": {"id": STRANGER, "name": "Stranger", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })),
                            _ => None,
                        })
                        .collect();
                    Json(list)
                }),
            )
            .route(
                "/nexus/v0/user/{id}/following",
                get(|| async { Json(serde_json::json!([ANA])) }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get(|| async {
                    Json(serde_json::json!({
                        "details": {"id": ME, "name": "Me", "links": []},
                        "counts": {"followers": 0, "following": 1}
                    }))
                    .into_response()
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        clear_group_cache();
        let dir = tempfile::tempdir().unwrap();
        let cfg = pm_pubky::config::PmPubkyConfig {
            pinakes_base: base.clone(),
            nexus_base: format!("{base}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, cfg).await;
        s.set_test_owner(Some(ME));
        s.tidal.write().unwrap().v1_base = format!("{base}/v1");
        crate::tidal_unofficial::update(&s, &crate::accounts::Who::Owner, |st| {
            st.enabled = true;
            st.session = Some(crate::tidal_unofficial::Session {
                access_token: "AT".into(),
                expires_at: pm_library::db::now_unix() + 3600,
                user_id: Some("acct-me".into()),
                country: "CH".into(),
                ..Default::default()
            });
        });

        let rel_mbid = pm_model::Mbid::parse("11111111-2222-3333-4444-555555555555").unwrap();
        let agreed_mbid = pm_model::Mbid::parse("22222222-3333-4444-5555-666666666666").unwrap();
        let direct_rec = "https://musicbrainz.org/recording/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

        {
            let lib = s.library.lock().unwrap();
            // 1. Direct tagged song
            let mut direct = crate::tests::untagged_track(
                std::path::PathBuf::from("/music/direct.flac"),
                "Direct Dub",
                "Solo",
            );
            direct.canonical = Some((
                pm_model::MusicUri::parse(direct_rec).unwrap(),
                pm_model::Confidence::TaggedMbid,
            ));
            lib.upsert_track(&direct).unwrap();
            lib.add_tag("tag-song", direct_rec, "dub", 1).unwrap();

            // 2. Library album with release_mbid and 24 tracks (tests GROUP_TRACK_CAP = 20)
            for n in 1..=24 {
                let mut tr = crate::tests::untagged_track(
                    std::path::PathBuf::from(format!("/music/libalb_{n}.flac")),
                    &format!("LibAlb {n}"),
                    "LibAlb Artist",
                );
                tr.track_no = Some(n);
                tr.album = Some(pm_model::Album {
                    id: None,
                    title: "Lib Album".into(),
                    album_artist: Some("LibAlb Artist".into()),
                    year: Some(2024),
                    release_mbid: Some(rel_mbid),
                    release_group_mbid: None,
                    upc: None,
                    total_discs: None,
                });
                let lid = lib.upsert_track(&tr).unwrap();
                if n == 1 {
                    lib.add_tag(
                        "tag-unrelated-lib",
                        &format!("library:track:{}", lid.0),
                        "chill",
                        2,
                    )
                    .unwrap();
                }
            }
            lib.add_tag(
                "tag-alb1",
                &format!("https://musicbrainz.org/release/{rel_mbid}"),
                "dub",
                2,
            )
            .unwrap();
            lib.add_tag("tag-unrelated-tidal", "https://tidal.com/track/70001", "chill", 2)
                .unwrap();

            // 3. Library album identified via agreed_release (albums.release_mbid = None)
            let mut ag = crate::tests::untagged_track(
                std::path::PathBuf::from("/music/agreed.flac"),
                "Agreed Track",
                "Agreed Artist",
            );
            ag.album = Some(pm_model::Album {
                id: None,
                title: "Agreed Album".into(),
                album_artist: Some("Agreed Artist".into()),
                year: Some(2023),
                release_mbid: None,
                release_group_mbid: None,
                upc: None,
                total_discs: None,
            });
            ag.canonical = Some((
                pm_model::MusicUri::parse(
                    "https://musicbrainz.org/recording/bbbbbbbb-cccc-dddd-eeee-ffffffffffff",
                )
                .unwrap(),
                pm_model::Confidence::ConfirmedByUser,
            ));
            let ag_id = lib.upsert_track(&ag).unwrap();
            lib.set_identify_state(ag_id.0, "matched", None).unwrap();
            lib.set_identify_release(ag_id.0, &agreed_mbid).unwrap();
            lib.add_tag(
                "tag-alb2",
                &format!("https://musicbrainz.org/release/{agreed_mbid}"),
                "dub",
                3,
            )
            .unwrap();
        }

        // A. Saved collection without tag_albums / tag_artists picks only song tags (backwards compatible)
        let saved_main: Rules =
            serde_json::from_value(serde_json::json!({"reach": "me", "tags": ["dub"], "limit": 200}))
                .unwrap();
        assert!(!saved_main.tag_albums && !saved_main.tag_artists);
        let (res_saved, _) = evaluate_pool(&s, &saved_main).await.unwrap();
        assert_eq!(
            res_saved.matched, 1,
            "saved collection without switches picks only direct song tags"
        );
        assert!(res_saved.items[0].why.is_none());

        // B. Album scope enabled on `reach: me`: direct song (1) + Lib Album (20 cap) + Agreed Album (1) = 22
        let me_albums: Rules = serde_json::from_value(serde_json::json!({
            "reach": "me",
            "tags": ["dub"],
            "tag_albums": true,
            "tag_artists": false,
            "limit": 200
        }))
        .unwrap();
        let (res_me, _) = evaluate_pool(&s, &me_albums).await.unwrap();
        assert_eq!(
            res_me.matched, 22,
            "1 direct song + 20 capped album + 1 agreed album"
        );
        let direct_item = res_me
            .items
            .iter()
            .find(|it| it.title.as_deref() == Some("Direct Dub"))
            .unwrap();
        assert!(direct_item.why.is_none(), "direct song tag needs no group reason");
        let alb_item = res_me
            .items
            .iter()
            .find(|it| it.title.as_deref() == Some("LibAlb 1"))
            .unwrap();
        assert_eq!(alb_item.why.as_deref(), Some("album tagged #dub"));
        assert!(res_me
            .items
            .iter()
            .any(|it| it.title.as_deref() == Some("Agreed Track")));

        // C. "Leave out" (`exclude.artists`) and `limit` still win over expanded album songs
        let excluded: Rules = serde_json::from_value(serde_json::json!({
            "reach": "me",
            "tags": ["dub"],
            "tag_albums": true,
            "exclude": {"artists": ["Agreed Artist"]},
            "limit": 5
        }))
        .unwrap();
        let (res_excl, _) = evaluate_pool(&s, &excluded).await.unwrap();
        assert_eq!(res_excl.tracks.len(), 5);
        assert!(!res_excl
            .items
            .iter()
            .any(|it| it.title.as_deref() == Some("Agreed Track")));

        // D. Following reach with TIDAL album + artist: capped at 20 each, cached, truthful reason naming ONLY Ana,
        //    and only uses the asking person's sign-in (`Who::Nobody` never borrows Owner's TIDAL session).
        let net_both: Rules = serde_json::from_value(serde_json::json!({
            "reach": "following",
            "tags": ["dub"],
            "tag_albums": true,
            "tag_artists": true,
            "limit": 200
        }))
        .unwrap();
        let (res_nobody, _) = evaluate_pool(&s, &net_both).await.unwrap();
        assert_eq!(
            res_nobody.matched, 0,
            "Who::Nobody must not borrow Owner's TIDAL session"
        );
        assert_eq!(alb_hits.load(Ordering::SeqCst), 0);

        let (res_net, _) = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, evaluate_pool(&s, &net_both))
            .await
            .unwrap();
        assert_eq!(res_net.matched, 40, "20 from TIDAL album + 20 from TIDAL artist");
        assert_eq!(alb_hits.load(Ordering::SeqCst), 1);
        assert_eq!(art_hits.load(Ordering::SeqCst), 1);
        let net_alb = res_net
            .items
            .iter()
            .find(|it| it.title.as_deref() == Some("TidalAlb 1"))
            .unwrap();
        assert_eq!(net_alb.why.as_deref(), Some("album tagged #dub by Ana"));
        assert!(!net_alb.why.as_deref().unwrap_or("").contains("Stranger"));
        let net_art = res_net
            .items
            .iter()
            .find(|it| it.title.as_deref() == Some("TidalArt 1"))
            .unwrap();
        assert_eq!(net_art.why.as_deref(), Some("artist tagged #dub by Ana"));

        // Repeat preview uses cached service group tracks (no second TIDAL HTTP fetch)
        let (res_cached, _) = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, evaluate_pool(&s, &net_both))
            .await
            .unwrap();
        assert_eq!(res_cached.matched, 40);
        assert_eq!(alb_hits.load(Ordering::SeqCst), 1);
        assert_eq!(art_hits.load(Ordering::SeqCst), 1);

        // Qobuz album tracks get open.qobuz.com page URLs cleanly for dedup & links
        let qobuz_tracks = tracks_from_source_item(
            "qobuz",
            pm_sources::types::SourceItem {
                source: "qobuz".into(),
                id: "album:0060253780968".into(),
                title: "Q Alb".into(),
                creator: Some("Q Art".into()),
                year: Some(2024),
                description: None,
                licence: None,
                image: None,
                url: "https://open.qobuz.com/album/0060253780968".into(),
                tracks: vec![pm_sources::types::SourceTrack {
                    title: "Q Song".into(),
                    track_no: Some(1),
                    disc_no: None,
                    duration_ms: Some(180_000),
                    format: "flac".into(),
                    url: "qobuz:track:5966783".into(),
                    artist: Some("Q Art".into()),
                    image: None,
                    album: None,
                    album_url: None,
                }],
                library_album_id: None,
                ..Default::default()
            },
        );
        assert_eq!(qobuz_tracks.len(), 1);
        assert_eq!(qobuz_tracks[0].uri, "https://open.qobuz.com/track/5966783");
        assert_eq!(
            qobuz_tracks[0].page.as_deref(),
            Some("https://open.qobuz.com/track/5966783")
        );

        // Direct song match does NOT adopt group taggers when merged with an expanded album entry
        let mut p_guard = PoolBuilder::new();
        p_guard.insert(
            PoolEntry {
                track: None,
                uri: "https://tidal.com/track/70001".into(),
                sites: vec!["TIDAL".into()],
                title: Some("TidalAlb 1".into()),
                artist: Some("Tidal Creator".into()),
                album: None,
                year: None,
                image: None,
                duration_ms: None,
                user_tags: HashSet::new(),
                network_tags: HashSet::from(["dub".into()]),
                suggested_tags: HashSet::new(),
                from_network: true,
                bookmarked: false,
                tagged_by: Vec::new(),
                why: None,
                direct_tag_match: true,
                plays: (0, 0),
                site: Some("TIDAL".into()),
                page: Some("https://tidal.com/track/70001".into()),
                playable: Some("tidal:track:70001".into()),
                also_on: Vec::new(),
                ..Default::default()
            },
            vec!["svc:tidal:track:70001".into()],
        );
        p_guard.insert(
            PoolEntry {
                track: None,
                uri: "https://tidal.com/track/70001".into(),
                sites: vec!["TIDAL".into()],
                title: Some("TidalAlb 1".into()),
                artist: Some("Tidal Creator".into()),
                album: None,
                year: None,
                image: None,
                duration_ms: None,
                user_tags: HashSet::new(),
                network_tags: HashSet::from(["dub".into()]),
                suggested_tags: HashSet::new(),
                from_network: true,
                bookmarked: false,
                tagged_by: vec![crate::smart_network::Tagger {
                    key: ANA.into(),
                    name: Some("Ana".into()),
                    labels: vec!["dub".into()],
                }],
                why: Some("album tagged #dub by Ana".into()),
                direct_tag_match: false,
                plays: (0, 0),
                site: Some("TIDAL".into()),
                page: Some("https://tidal.com/track/70001".into()),
                playable: Some("tidal:track:70001".into()),
                also_on: Vec::new(),
                ..Default::default()
            },
            vec!["svc:tidal:track:70001".into()],
        );
        let merged_direct = p_guard.finish().pop().unwrap();
        assert!(merged_direct.why.is_none());
        assert!(
            merged_direct.tagged_by.is_empty(),
            "direct song must not inherit album tagger Ana: {:?}",
            merged_direct.tagged_by
        );
    }

    #[tokio::test]
    async fn update_rejects_empty_name_and_keeps_existing_title() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let caller = Caller {
            role: crate::accounts::Role::Owner,
            key: None,
        };
        let rules: Rules = serde_json::from_value(serde_json::json!({
            "rules": [{"field": "genre", "op": "contains", "value": "ambient"}]
        }))
        .unwrap();
        let resp = create(
            State(s.clone()),
            Extension(caller.clone()),
            Json(SaveSmart {
                name: "Night Mix".into(),
                rules: rules.clone(),
            }),
        )
        .await
        .unwrap();
        let body = axum::body::to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
        let created: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let id = created["id"].as_str().unwrap().to_string();

        let err = update(
            State(s.clone()),
            Extension(caller),
            Path(id.clone()),
            Json(SaveSmart {
                name: "   ".into(),
                rules,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::BAD_REQUEST);
        assert_eq!(err.message, "Give it a name");
        let saved = load_playlist(&s, &id).unwrap();
        assert_eq!(saved.name, "Night Mix");
    }
}
