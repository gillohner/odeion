//! Smart playlists (UX review #9): songs chosen by rules over your library and your own Pubky
//! tags, worked out each time they're opened or played, so they change as the library does.
//! A playlist can also start from **seeds** (songs, artists, albums, genres; compare-music-assistant
//! #13): the pool is then the songs the library finds similar to them (the "keep playing" logic),
//! the rules narrow it, and a length in minutes and exclusions (artists, genres, songs, recently
//! played) trim it.
//! The rules are kept on the node (`smart.<id>`) and travel to the homeserver with the owner's
//! other settings; no new public object type.

use crate::state::NodeState;
use crate::types::{DiscoverItem, PlayPlaylist, PlaySource, PlayedPlaylist, PlaysFrom};
use crate::{ApiError, ApiResult};
use axum::extract::{Path, State};
use axum::Json;
use pm_model::{MusicUri, Track};
use rand::seq::SliceRandom;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const KEY_PREFIX: &str = "smart.";

/// The music feeds whose delete didn't reach the homeserver (it didn't answer, or the node wasn't
/// signed in): tried again in the background at the next smart playlist list or write, so none
/// stays there with nothing pointing to it (review of #159, L6). This node's own: not under
/// [`KEY_PREFIX`], so it isn't a smart playlist and isn't in the settings copy.
pub const GONE_FEEDS_KEY: &str = "smart_feeds.gone";

use pm_pubky::smart_rules::{
    check_rules, entry_keeps as shared_entry_keeps, norm_isrc, norm_tag, norm_url,
    reach_matches_tags as shared_reach_matches_tags, service_label, text_val as text, Check, RuleTarget,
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
    pub site: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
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

#[derive(Clone)]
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
    plays: (u64, i64),
    site: Option<String>,
    page: Option<String>,
    playable: Option<String>,
    also_on: Vec<pm_sources::types::Version>,
}

impl PoolEntry {
    fn push_site(&mut self, site: &str) {
        let s = site.trim();
        if !s.is_empty() && !self.sites.iter().any(|x| x.eq_ignore_ascii_case(s)) {
            self.sites.push(s.to_string());
        }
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
        for tb in &other.tagged_by {
            match self.tagged_by.iter_mut().find(|x| x.key == tb.key) {
                Some(cur) => {
                    for l in &tb.labels {
                        if !cur.labels.contains(l) {
                            cur.labels.push(l.clone());
                        }
                    }
                }
                None => self.tagged_by.push(tb.clone()),
            }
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

    fn insert(&mut self, mut entry: PoolEntry, keys: Vec<String>) -> usize {
        if let Some(t) = entry.track.as_ref() {
            let title = t.title.clone();
            let artist_str = (!t.artists.is_empty()).then(|| {
                t.artists
                    .iter()
                    .map(|a| a.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            });
            let album = t.album.as_ref().map(|a| a.title.clone());
            let year = t.album.as_ref().and_then(|a| a.year);
            let dur = t.duration_ms;
            entry.push_site("Library");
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
        let raw_hits: Vec<usize> = keys
            .iter()
            .filter_map(|k| self.keys.get(k))
            .flatten()
            .copied()
            .collect();
        let mut hits: Vec<usize> = raw_hits.into_iter().map(|i| self.resolve(i)).collect();
        hits.sort_unstable();
        hits.dedup();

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
        }
    }
}

impl RuleTarget for PoolTarget<'_> {
    fn has_genres(&self) -> bool {
        self.entry.track.is_some()
    }
    fn has_play_stats(&self) -> bool {
        self.entry.track.is_some()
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

fn check(r: &Rules) -> Result<(), ApiError> {
    check_rules(r).map_err(ApiError::bad_request)?;
    crate::smart_network::check(r)?;
    Ok(())
}

/// The songs these rules pick right now.
fn facts(lib: &pm_library::Library) -> Result<Facts, ApiError> {
    let marked = crate::bookmarks::collect(lib)?;
    Ok(Facts {
        bookmarks: marked.tracks.iter().filter_map(|t| t.id.map(|i| i.0)).collect(),
        plays: lib.play_stats()?,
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

fn load_all(s: &NodeState) -> Vec<SmartPlaylist> {
    let mut v: Vec<SmartPlaylist> = s
        .library
        .lock()
        .expect("library poisoned")
        .settings_with_prefix(KEY_PREFIX)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(_, j)| serde_json::from_str(&j).ok())
        .collect();
    v.sort_by_key(|a| a.name.to_lowercase());
    v
}

fn load(s: &NodeState, id: &str) -> Result<SmartPlaylist, ApiError> {
    s.library
        .lock()
        .expect("library poisoned")
        .get_setting(&format!("{KEY_PREFIX}{id}"))?
        .and_then(|j| serde_json::from_str(&j).ok())
        .ok_or_else(|| ApiError::not_found("no such smart playlist"))
}

fn store(s: &NodeState, p: &SmartPlaylist) -> Result<(), ApiError> {
    s.library.lock().expect("library poisoned").set_setting(
        &format!("{KEY_PREFIX}{}", p.id),
        &serde_json::to_string(p).expect("serializes"),
    )?;
    Ok(())
}

/// `GET /v1/smart`.
pub(crate) async fn list(State(s): State<Arc<NodeState>>) -> ApiResult<Vec<SmartPlaylist>> {
    sweep_gone(&s);
    Ok(Json(load_all(&s)))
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
    Json(b): Json<SaveSmart>,
) -> ApiResult<SmartPlaylist> {
    check(&b.rules)?;
    let name = b.name.trim().chars().take(100).collect::<String>();
    if name.is_empty() {
        return Err(ApiError::bad_request("Give it a name"));
    }
    sweep_gone(&s);
    let mut p = SmartPlaylist {
        id: crate::tidal::random_urlsafe(9),
        name,
        rules: b.rules,
        feed: None,
    };
    sync_feed(&s, &mut p).await?;
    if let Err(e) = store(&s, &p) {
        // Not kept here: its new feed would point at nothing
        if let Some(f) = p.feed {
            forget_feed(&s, f).await;
        }
        return Err(e);
    }
    Ok(Json(p))
}

/// With tags from the network the smart playlist is also a music feed on the homeserver; back to
/// `me` or `suggested` its feed goes.
async fn sync_feed(s: &Arc<NodeState>, p: &mut SmartPlaylist) -> Result<(), ApiError> {
    if !matches!(p.rules.reach.as_str(), "me" | "suggested") {
        let f = crate::smart_network::save_feed(s, p)
            .await
            .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e))?;
        p.feed = Some(f);
    } else if let Some(f) = p.feed.take() {
        forget_feed(s, f).await;
    }
    Ok(())
}

/// Deletes a feed nothing points to any more; one the homeserver doesn't delete now is kept in
/// [`GONE_FEEDS_KEY`] to try again.
async fn forget_feed(s: &NodeState, f: crate::smart_network::FeedRef) {
    if let Err(e) = crate::smart_network::delete_feed(s, &f).await {
        tracing::warn!(error = %e, "removing a smart playlist's music feed; tried again later");
        edit_gone(s, |v| {
            if !v.iter().any(|g| g.id == f.id) {
                v.push(f);
            }
        });
    }
}

fn gone(s: &NodeState) -> Vec<crate::smart_network::FeedRef> {
    s.library
        .lock()
        .expect("library poisoned")
        .get_setting(GONE_FEEDS_KEY)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default()
}

/// Changes the feeds left to delete, read and written under one lock.
fn edit_gone(s: &NodeState, f: impl FnOnce(&mut Vec<crate::smart_network::FeedRef>)) {
    let lib = s.library.lock().expect("library poisoned");
    let mut v: Vec<crate::smart_network::FeedRef> = lib
        .get_setting(GONE_FEEDS_KEY)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default();
    f(&mut v);
    let r = if v.is_empty() {
        lib.delete_setting(GONE_FEEDS_KEY).map(|_| ())
    } else {
        lib.set_setting(GONE_FEEDS_KEY, &serde_json::to_string(&v).expect("serializes"))
    };
    if let Err(e) = r {
        tracing::warn!(error = %e, "keeping the music feeds left to delete");
    }
}

/// Tries the feeds left to delete again, in the background (a delete that still fails stays).
fn sweep_gone(s: &Arc<NodeState>) {
    let pending = gone(s);
    if pending.is_empty() || s.sync_handle().is_none() {
        return;
    }
    let s = s.clone();
    tokio::spawn(async move {
        for f in pending {
            if crate::smart_network::delete_feed(&s, &f).await.is_ok() {
                edit_gone(&s, |v| v.retain(|g| g.id != f.id));
            }
        }
    });
}

/// `GET /v1/smart/{id}`: the saved collection and its rules (no evaluation).
pub(crate) async fn get(State(s): State<Arc<NodeState>>, Path(id): Path<String>) -> ApiResult<SmartPlaylist> {
    sweep_gone(&s);
    Ok(Json(load(&s, &id)?))
}

/// `PUT /v1/smart/{id}`.
pub(crate) async fn update(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(b): Json<SaveSmart>,
) -> ApiResult<SmartPlaylist> {
    check(&b.rules)?;
    sweep_gone(&s);
    let mut p = load(&s, &id)?;
    let prev_reach = p.rules.reach.clone();
    let had_feed = p.feed.is_some();
    p.name = b.name.trim().chars().take(100).collect();
    p.rules = b.rules;
    sync_feed(&s, &mut p).await?;
    if let Err(e) = store(&s, &p) {
        // A feed written just now (the old one keeps its id, so the stored playlist names it)
        if let Some(f) = p.feed.filter(|_| !had_feed) {
            forget_feed(&s, f).await;
        }
        return Err(e);
    }
    if prev_reach != "suggested" && p.rules.reach == "suggested" {
        if let Some(sync) = s.sync_handle() {
            let st = s.clone();
            tokio::spawn(async move {
                let _ = sync.backup_settings(&st).await;
            });
        }
    }
    Ok(Json(p))
}

/// `DELETE /v1/smart/{id}`.
pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> ApiResult<serde_json::Value> {
    sweep_gone(&s);
    let p = load(&s, &id)?;
    if let Some(f) = p.feed {
        forget_feed(&s, f).await;
    }
    s.library
        .lock()
        .expect("library poisoned")
        .delete_setting(&format!("{KEY_PREFIX}{id}"))?;
    Ok(Json(serde_json::json!({ "deleted": id })))
}

/// `GET /v1/smart/{id}/tracks`: its songs right now.
pub(crate) async fn tracks(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> ApiResult<serde_json::Value> {
    let p = load(&s, &id)?;
    if !pm_pubky::smart_rules::is_known_reach(&p.rules.reach) {
        return Ok(Json(serde_json::json!({
            "playlist": p,
            "matched": 0,
            "tracks": [],
            "items": [],
            "unchecked": 0,
            "network": [],
            "network_note": "This version of Odeion can\u{2019}t fill collections with that choice yet.",
        })));
    }
    check(&p.rules)?;
    let (r, _) = evaluate_pool(&s, &p.rules).await?;
    Ok(Json(serde_json::json!({
        "playlist": p,
        "matched": r.matched,
        "tracks": r.tracks,
        "items": r.items,
        "unchecked": r.unchecked,
        "network": r.network,
        "network_note": r.network_note,
    })))
}

/// `POST /v1/smart/preview {rules, matches, sort, limit}`: what the rules pick, while editing.
pub(crate) async fn preview(State(s): State<Arc<NodeState>>, Json(r): Json<Rules>) -> ApiResult<SmartResult> {
    check(&r)?;
    let (out, _) = evaluate_pool(&s, &r).await?;
    Ok(Json(out))
}

/// `POST /v1/smart/{id}/play {zone, replace}`: resolve each song via the caller's play order and
/// queue it into the zone.
pub(crate) async fn play(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<PlayPlaylist>,
) -> ApiResult<PlayedPlaylist> {
    let zone = s
        .zones
        .get(&pm_zones::ZoneId::new(&body.zone))
        .ok_or_else(|| ApiError::not_found(format!("no zone {}", body.zone)))?;
    let p = load(&s, &id)?;
    if !pm_pubky::smart_rules::is_known_reach(&p.rules.reach) {
        return Err(ApiError::bad_request(
            "This version of Odeion can\u{2019}t fill collections with that choice yet.",
        ));
    }
    check(&p.rules)?;
    let (res, queues) = evaluate_pool(&s, &p.rules).await?;
    let mut items = Vec::new();
    let mut missing = Vec::new();
    for (it, q) in res.items.iter().zip(queues) {
        match q {
            Some(qi) => items.push(qi),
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
    crate::listens::zone_changed_by(&s, &body.zone, true);
    crate::playlists::queue_into(&zone, items, body.replace).await;
    Ok(Json(PlayedPlaylist { queued, missing }))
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
    })
}

fn library_track_id_of(u: &str) -> Option<i64> {
    u.trim()
        .strip_prefix("library:track:")
        .and_then(|s| s.parse::<i64>().ok())
}

fn add_non_library_annotations(
    pool: &mut PoolBuilder,
    tag_rows: &[pm_library::db::TagRow],
    bookmark_rows: &[pm_library::db::BookmarkRow],
    saved: &[(String, pm_sources::types::SourceHit)],
    network: &[crate::smart_network::NetworkItem],
    described: &HashMap<String, DiscoverItem>,
    live_ids: &HashSet<i64>,
) {
    let enrich = |u: &str, e: &mut PoolEntry, keys: &mut Vec<String>| {
        if let Some(d) = described.get(&norm_url(u)) {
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
            if let Some(gid) = &d.group_id {
                keys.push(format!("pg:{gid}"));
            }
            if e.title.is_none() {
                e.title = d.title.clone();
            }
            if e.artist.is_none() {
                e.artist = d.artist.clone();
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
            for v in &d.also_on {
                keys_for_uri(&v.url, keys);
                if !e.also_on.iter().any(|x| norm_url(&x.url) == norm_url(&v.url)) {
                    e.also_on.push(v.clone());
                }
            }
        }
        true
    };

    for tr in tag_rows {
        if url_is_non_song(&tr.uri) || library_track_id_of(&tr.uri).is_some_and(|id| !live_ids.contains(&id))
        {
            continue;
        }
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
            plays: (0, 0),
            site: crate::discover::service_link(&tr.uri, true).map(|l| service_label(l.service)),
            page: tr.uri.starts_with("http").then(|| tr.uri.clone()),
            playable: crate::discover::playable_uri(&tr.uri),
            also_on: service_version(&tr.uri).into_iter().collect(),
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
            plays: (0, 0),
            site: crate::discover::service_link(&br.uri, false).map(|l| service_label(l.service)),
            page: br.uri.starts_with("http").then(|| br.uri.clone()),
            playable: crate::discover::playable_uri(&br.uri),
            also_on: service_version(&br.uri).into_iter().collect(),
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
            plays: (0, 0),
            site: Some(svc_name),
            page: (!url.is_empty()).then(|| url.clone()),
            playable: hit.uri.clone(),
            also_on: ver.into_iter().collect(),
        };
        if !url.is_empty() && !enrich(&url, &mut entry, &mut keys) {
            continue;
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
        };
        if !enrich(&net.uri, &mut entry, &mut keys) {
            continue;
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
    let mut tags: Vec<String> = e.user_tags.iter().chain(e.network_tags.iter()).cloned().collect();
    tags.sort();
    tags.dedup();
    let mut suggested: Vec<String> = e.suggested_tags.iter().cloned().collect();
    suggested.sort();
    suggested.dedup();
    let item = SmartItem {
        uri: e.uri.clone(),
        title: e.title.clone().or(resolved.view.title),
        artist: e.artist.clone().or(resolved.view.artist),
        album: e.album.clone(),
        year: e.year,
        image: e.image.clone().or(resolved.view.image),
        duration_ms: e.duration_ms.or(resolved.view.duration_ms),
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
        site: e.site.clone(),
        page: e.page.clone().or(resolved.view.page),
    };
    (item, queue)
}

fn join_notes(a: Option<String>, b: Vec<String>) -> Option<String> {
    let mut parts: Vec<String> = a.into_iter().chain(b).filter(|s| !s.trim().is_empty()).collect();
    parts.dedup();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

async fn evaluate_pool(
    s: &Arc<NodeState>,
    r: &Rules,
) -> Result<(SmartResult, Vec<Option<pm_zones::QueueItem>>), ApiError> {
    let net_res = crate::smart_network::network(s, r).await;
    let (mut network, net_note) = match net_res {
        Ok(ans) => (ans.items, ans.note),
        Err(no) => (no.last_known, Some(no.note)),
    };

    if r.rules.is_empty() && r.seeds.is_empty() && r.tags.is_empty() {
        return Ok((
            SmartResult {
                matched: 0,
                tracks: Vec::new(),
                items: Vec::new(),
                unchecked: 0,
                network: Vec::new(),
                network_note: None,
            },
            Vec::new(),
        ));
    }

    let (tag_rows, pending_tags, bookmark_rows, seed_lib_tracks, pool_facts) = {
        let lib = s.library.lock().expect("library poisoned");
        let f = facts(&lib)?;
        let tag_rows = lib.list_tags(None)?;
        let pending = crate::tags::pending_labels(&lib);
        let bookmark_rows = lib.list_bookmarks()?;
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
                let wanted = lib.search_wanted_uris_by_suggested_tags(&want_tags_c, match_all, true, true)?;
                let by_uri: HashMap<String, HashSet<String>> = wanted
                    .iter()
                    .map(|wm| (norm_url(&wm.uri), wm.labels.iter().cloned().collect()))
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

    // Reach "me" stays completely local (zero Pinakes / provider / MusicBrainz calls); network
    // reaches only ask Pinakes cleanly (4s total budget, 5m cached misses, never 500 library songs).
    // What a person bookmarked, or saved on TIDAL or Qobuz, is private and never sent: it joins by
    // the ids the node has (ISRC, service id).
    let described: HashMap<String, DiscoverItem> = if uses_network {
        let mut describe_candidates: Vec<String> = Vec::new();
        let mut seen_cand: HashSet<String> = HashSet::new();
        let mut push_cand = |u: String| {
            if !u.is_empty() && seen_cand.insert(norm_url(&u)) {
                describe_candidates.push(u);
            }
        };
        for n in &network {
            push_cand(n.uri.clone());
        }
        if needs_external {
            for tr in &tag_rows {
                if want_tag_row(tr) && !url_is_non_song(&tr.uri) && !tr.uri.starts_with("library:") {
                    push_cand(tr.uri.clone());
                }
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
    } else if needs_external {
        // Names the node wrote down before (a bookmark or a tag holds only the address)
        let mut uris: Vec<&str> = tag_rows
            .iter()
            .filter(|tr| want_tag_row(tr))
            .map(|tr| tr.uri.as_str())
            .chain(bookmark_rows.iter().map(|br| br.uri.as_str()))
            .filter(|u| u.starts_with("http") && !url_is_non_song(u))
            .collect();
        uris.sort_unstable();
        uris.dedup();
        uris.truncate(5000);
        let lib = s.library.lock().expect("library poisoned");
        crate::discover::described_before(&lib, &uris)
            .into_iter()
            .map(|(u, d)| (norm_url(&u), d))
            .collect()
    } else {
        HashMap::new()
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
        let uri = t
            .publishable_uri()
            .map(|u| u.to_url())
            .unwrap_or_else(|| format!("library:track:{id}"));
        if let Some(gid) = described.get(&norm_url(&uri)).and_then(|d| d.group_id.as_ref()) {
            keys.push(format!("pg:{gid}"));
        }
        let plays = pool_facts.plays.get(&id).copied().unwrap_or((0, 0));
        let utags = lib_tags_by_id.get(&id).cloned().unwrap_or_default();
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
            network_tags: HashSet::new(),
            suggested_tags: stags,
            from_network: false,
            bookmarked: pool_facts.bookmarks.contains(&id),
            tagged_by: Vec::new(),
            plays,
            site: None,
            page: None,
            playable: None,
            also_on: Vec::new(),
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
            let id_hit = library_track_id_of(&tr.uri).is_some_and(|id| seed_ids.contains(&id));
            if id_hit || tr_keys.iter().any(|k| pool.keys.contains_key(k)) {
                add_non_library_annotations(
                    &mut pool,
                    std::slice::from_ref(tr),
                    &[],
                    &[],
                    &[],
                    &described,
                    &seed_ids,
                );
            }
        }
        for br in &bookmark_rows {
            let mut br_keys = Vec::new();
            keys_for_uri(&br.uri, &mut br_keys);
            let id_hit = library_track_id_of(&br.uri).is_some_and(|id| seed_ids.contains(&id));
            if id_hit || br_keys.iter().any(|k| pool.keys.contains_key(k)) {
                add_non_library_annotations(
                    &mut pool,
                    &[],
                    std::slice::from_ref(br),
                    &[],
                    &[],
                    &described,
                    &seed_ids,
                );
            }
        }
        for net in &network {
            let mut n_keys = Vec::new();
            keys_for_uri(&net.uri, &mut n_keys);
            if let Some(p) = &net.page {
                keys_for_uri(p, &mut n_keys);
            }
            if let Some(d) = described.get(&norm_url(&net.uri)) {
                for v in &d.also_on {
                    keys_for_uri(&v.url, &mut n_keys);
                }
            }
            if n_keys.iter().any(|k| pool.keys.contains_key(k)) {
                add_non_library_annotations(
                    &mut pool,
                    &[],
                    &[],
                    &[],
                    std::slice::from_ref(net),
                    &described,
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
                &tag_rows,
                &bookmark_rows,
                &saved,
                &network,
                &described,
                &live_ids,
            );
        }
        for t in all_tracks {
            let (entry, keys) = make_lib_entry(t, &described);
            pool.insert(entry, keys);
        }
        for wm in suggested_wanted {
            if wm.labels.is_empty() {
                continue;
            }
            let mut keys = Vec::new();
            keys_for_uri(&wm.uri, &mut keys);
            if let Some(m) = &wm.recording_mbid {
                let k = format!("mb:{}", m.to_lowercase());
                if !keys.contains(&k) {
                    keys.push(k);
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
                pool.slots[root].entry.suggested_tags.extend(wm.labels);
            } else if !url_is_non_song(&wm.uri) {
                let link = crate::discover::service_link(&wm.uri, true);
                let svc_label = link.as_ref().map(|l| service_label(l.service));
                let title = link
                    .as_ref()
                    .map(|l| format!("{} · {}", l.service, l.id))
                    .unwrap_or_else(|| wm.uri.clone());
                let entry = PoolEntry {
                    track: None,
                    uri: wm.uri.clone(),
                    sites: svc_label.clone().into_iter().collect(),
                    title: Some(title),
                    artist: None,
                    album: None,
                    year: None,
                    image: None,
                    duration_ms: None,
                    user_tags: HashSet::new(),
                    network_tags: HashSet::new(),
                    suggested_tags: wm.labels.into_iter().collect(),
                    from_network: false,
                    bookmarked: false,
                    tagged_by: Vec::new(),
                    plays: (0, 0),
                    site: svc_label,
                    page: wm.uri.starts_with("http").then(|| wm.uri.clone()),
                    playable: crate::discover::playable_uri(&wm.uri),
                    also_on: service_version(&wm.uri).into_iter().collect(),
                };
                pool.insert(entry, keys);
            }
        }
    }

    let mut unchecked = 0usize;
    let mut picked: Vec<PoolEntry> = Vec::new();
    for entry in pool.finish() {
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
        let lib = s.library.lock().expect("library poisoned");
        let f = facts(&lib)?;
        network.retain(|it| {
            let in_library = MusicUri::parse(&it.uri)
                .ok()
                .and_then(|u| lib.tracks_by_canonical(&u).ok())
                .and_then(|ts| ts.into_iter().next());
            let mut utags = user_tags_by_url
                .get(&norm_url(&it.uri))
                .cloned()
                .unwrap_or_default();
            if let Some(id) = in_library.as_ref().and_then(|t| t.id).map(|i| i.0) {
                if let Some(extra) = lib_tags_by_id.get(&id) {
                    utags.extend(extra.iter().cloned());
                }
            }
            match in_library {
                Some(t) => {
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
                        user_tags: utags,
                        network_tags: HashSet::new(),
                        suggested_tags: HashSet::new(),
                        from_network: true,
                        bookmarked: false,
                        tagged_by: it.tagged_by.clone(),
                        plays: (0, 0),
                        site: it.site.clone(),
                        page: it.page.clone(),
                        playable: None,
                        also_on: Vec::new(),
                    };
                    entry_keeps(r, &excl_artists, &e, &f) == Check::Yes
                }
                None => network_keeps(r, it, &utags),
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
}
