//! Persistent cache and query layer for Pinakes suggested tags (`labels` and `genre` facts).
//!
//! Pinakes returns `labels` on catalogue `POST /v1/resources/lookup` (at most 8 cards per request)
//! and `genre` facts + `credits` on `POST /v1/resolve`. This module persists both per canonical
//! Pinakes URI plus MusicBrainz ISRC->MBID resolution (`pinakes_isrc_mb`), maintains an inverted
//! `pinakes_uri_tags` index so tag search and smart collections stay fast at 20,000+ songs, and
//! orders suggestions `song` -> `album` -> `artist`.

use crate::db::{now_unix, Library};
use crate::error::Result;
use crate::matching::plain_name;
use pm_model::ids::{parse_pinakes_uri, MusicUri};
use pm_model::text::is_artist_name_label;
use pm_model::text::{decide_cache_update, CacheDecision, CacheStatus};
pub use pm_model::text::{ERROR_RETRY_SECS, NONE_RETRY_SECS, OK_REFRESH_SECS, PENDING_RETRY_SECS};
use pm_model::{Confidence, TrackId};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Attribution line for a Pinakes suggested tag or genre fact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuggestedCredit {
    pub field: String,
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

/// One suggested tag surfaced on a song, album, or artist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuggestedTag {
    pub label: String,
    /// Where this suggestion came from: `"song"`, `"album"`, or `"artist"`.
    pub from: String,
    /// Pinakes resource URI that carried this tag.
    pub source_uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit: Option<SuggestedCredit>,
}

/// Normalized Pinakes response payload to store in `pinakes_tag_cache`.
#[derive(Debug, Clone)]
pub struct PinakesCardWrite {
    pub uri: String,
    pub kind: String,
    pub mbid: Option<String>,
    pub isrcs: Vec<String>,
    pub labels: Vec<String>,
    pub genres: Vec<String>,
    pub credits: Vec<SuggestedCredit>,
    /// `"ok"`, `"lookup_empty"`, `"pending"`, or `"none"`.
    pub status: String,
    pub fetched_at: i64,
    pub next_retry_at: i64,
}

/// MusicBrainz IDs resolved from a service song's ISRC through the shared gate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IsrcMbRow {
    pub isrc: String,
    pub recording_mbid: Option<String>,
    pub artist_mbids: Vec<String>,
    pub artist_names: Vec<String>,
}

/// Progress counters for suggested tags filling (`GET /v1/tags/suggested/status`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuggestedStatus {
    pub total_songs: u64,
    pub with_tags: u64,
    pub waiting: u64,
    pub cached_ok: u64,
    pub waiting_artists: u64,
    pub waiting_albums: u64,
    pub waiting_wanted: u64,
}

/// Service or tagged/bookmarked song matching a suggested-tag query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WantedTagMatch {
    pub uri: String,
    /// Every address found for this song, `uri` first.
    pub uris: Vec<String>,
    pub labels: Vec<String>,
    pub recording_mbid: Option<String>,
    pub isrc: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedRow {
    uri: String,
    labels: Vec<String>,
    genres: Vec<String>,
    credits: Vec<SuggestedCredit>,
}

pub fn recording_uri(mbid: &str) -> String {
    format!("https://musicbrainz.org/recording/{mbid}")
}

pub fn isrc_uri(isrc: &str) -> Option<String> {
    let norm = isrc.trim().to_ascii_uppercase();
    (!norm.is_empty()).then(|| format!("https://musicbrainz.org/isrc/{norm}"))
}

pub fn release_group_uri(mbid: &str) -> String {
    format!("https://musicbrainz.org/release-group/{mbid}")
}

pub fn artist_uri(mbid: &str) -> String {
    format!("https://musicbrainz.org/artist/{mbid}")
}

/// [`Track::recording`](pm_model::Track::recording) in SQL, for the songs of `tracks t` without an
/// ID in their tags: `t.canonical_uri` is a recording that identification is sure of. (The `+`
/// keeps SQLite on the index of `canonical_uri`: "no ID" is most of a library without tagged IDs.)
pub(crate) fn identified_recording() -> String {
    format!(
        "+t.recording_mbid IS NULL
         AND t.canonical_uri >= 'https://musicbrainz.org/recording/'
         AND t.canonical_uri < 'https://musicbrainz.org/recording0'
         AND t.canonical_confidence_source <> 'fuzzy' AND t.canonical_confidence_score >= {}",
        Confidence::PUBLISH_THRESHOLD as f64
    )
}

/// The library's recordings to ask Pinakes about (`due`: a condition on their cache row `c`), as
/// two queries: by the ID in the tags, and by identification.
fn library_recordings_sql(due: &str) -> [String; 2] {
    let identified = identified_recording();
    [
        format!(
            "SELECT 'https://musicbrainz.org/recording/' || t.recording_mbid AS uri
             FROM tracks t
             LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/recording/' || t.recording_mbid)
             WHERE t.recording_mbid IS NOT NULL AND {due}
             GROUP BY t.recording_mbid
             LIMIT ?2"
        ),
        format!(
            "SELECT t.canonical_uri AS uri
             FROM tracks t
             LEFT JOIN pinakes_tag_cache c ON c.uri = t.canonical_uri
             WHERE {identified} AND {due}
             GROUP BY t.canonical_uri
             LIMIT ?2"
        ),
    ]
}

/// Tracks that are one of `n` recordings (bound as `?1`..`?n`), each with its recording's MBID.
fn tracks_of_recordings_sql(n: usize) -> String {
    let list = |before: &str| {
        (1..=n)
            .map(|i| format!("{before}?{i}"))
            .collect::<Vec<_>>()
            .join(",")
    };
    format!(
        "SELECT t.id, t.recording_mbid FROM tracks t WHERE t.recording_mbid IN ({})
         UNION ALL
         SELECT t.id, substr(t.canonical_uri, 35) FROM tracks t WHERE t.canonical_uri IN ({}) AND {}",
        list(""),
        list("'https://musicbrainz.org/recording/' || "),
        identified_recording()
    )
}

/// The library's tracks that are one of these recordings: `(track id, recording MBID)`.
fn tracks_of_recordings(conn: &Connection, mbids: &[String]) -> Result<Vec<(i64, String)>> {
    let mut out = Vec::new();
    for chunk in mbids.chunks(500) {
        let mut q = conn.prepare(&tracks_of_recordings_sql(chunk.len()))?;
        for row in q.query_map(rusqlite::params_from_iter(chunk), |r| Ok((r.get(0)?, r.get(1)?)))? {
            out.push(row?);
        }
    }
    Ok(out)
}

fn dedupe_keep_order(items: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item.clone());
        }
    }
    out
}

fn merge_credit(credits: &[SuggestedCredit], is_genre: bool) -> Option<SuggestedCredit> {
    let target_field = if is_genre { "genre" } else { "labels" };
    credits
        .iter()
        .find(|c| c.field == target_field)
        .or_else(|| credits.iter().find(|c| c.provider == "musicbrainz"))
        .or_else(|| credits.first())
        .cloned()
}

fn parse_cached_row(
    uri: String,
    labels_json: String,
    genres_json: String,
    credits_json: String,
) -> CachedRow {
    CachedRow {
        uri,
        labels: serde_json::from_str(&labels_json).unwrap_or_default(),
        genres: serde_json::from_str(&genres_json).unwrap_or_default(),
        credits: serde_json::from_str(&credits_json).unwrap_or_default(),
    }
}

fn collect_ordered_tags(
    sources: &[(&'static str, String)],
    rows_by_uri: &HashMap<String, CachedRow>,
    artist_names: &[&str],
) -> Vec<SuggestedTag> {
    let mut out = Vec::new();
    let mut seen_labels = HashSet::new();
    for (from, uri) in sources {
        let Some(row) = rows_by_uri.get(uri) else {
            continue;
        };
        for label in &row.labels {
            if is_artist_name_label(label, artist_names) || !seen_labels.insert(label.clone()) {
                continue;
            }
            out.push(SuggestedTag {
                label: label.clone(),
                from: (*from).to_string(),
                source_uri: row.uri.clone(),
                credit: merge_credit(&row.credits, false),
            });
        }
        for genre in &row.genres {
            if is_artist_name_label(genre, artist_names) || !seen_labels.insert(genre.clone()) {
                continue;
            }
            out.push(SuggestedTag {
                label: genre.clone(),
                from: (*from).to_string(),
                source_uri: row.uri.clone(),
                credit: merge_credit(&row.credits, true),
            });
        }
    }
    out
}

fn push_unique_uri(
    out: &mut Vec<(String, String)>,
    seen: &mut HashSet<String>,
    limit: usize,
    uri: String,
    kind: &str,
) {
    if out.len() < limit && !uri.is_empty() && seen.insert(uri.clone()) {
        out.push((uri, kind.to_string()));
    }
}

/// Canonicalize `tags` and `bookmarks` http(s) URIs before checking `pinakes_tag_cache`, so
/// uncanonicalized saved links (e.g. `tidal.com/browse/track/1` or query-string URLs) match
/// canonical cache keys and never re-queue forever or suffer SQL `LIMIT` starvation.
fn plan_tagged_bookmarked_uris(
    conn: &Connection,
    now: i64,
    limit: usize,
    for_resolve: bool,
    catalogue_on: bool,
    seen: &mut HashSet<String>,
    out: &mut Vec<(String, String)>,
) -> Result<()> {
    if out.len() >= limit {
        return Ok(());
    }
    let mut stmt = conn.prepare(
        "SELECT DISTINCT uri FROM (
            SELECT uri FROM tags WHERE deleted = 0 AND (uri LIKE 'https://%' OR uri LIKE 'http://%')
            UNION
            SELECT uri FROM bookmarks WHERE deleted = 0 AND (uri LIKE 'https://%' OR uri LIKE 'http://%')
         )
         ORDER BY uri",
    )?;
    let mut cands: Vec<(String, &'static str)> = Vec::new();
    let mut cand_seen: HashSet<String> = HashSet::new();
    for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let Some(canon) = parse_pinakes_uri(&row?) else {
            continue;
        };
        if for_resolve && catalogue_on && is_musicbrainz_or_isrc_uri(&canon) {
            continue;
        }
        if !seen.contains(&canon) && cand_seen.insert(canon.clone()) {
            cands.push((canon.clone(), kind_from_uri(&canon)));
        }
    }
    if cands.is_empty() {
        return Ok(());
    }
    let mut cache_state: HashMap<String, (String, i64)> = HashMap::new();
    for chunk in cands.chunks(500) {
        let ph = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let mut q = conn.prepare(&format!(
            "SELECT uri, status, next_retry_at FROM pinakes_tag_cache WHERE uri IN ({ph})"
        ))?;
        for r in q.query_map(rusqlite::params_from_iter(chunk.iter().map(|(u, _)| u)), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })? {
            let (u, st, retry) = r?;
            cache_state.insert(u, (st, retry));
        }
    }
    for (canon, kind) in cands {
        let due = match cache_state.get(&canon) {
            None => true,
            Some((st, retry)) if for_resolve => st == "lookup_empty" || *retry <= now,
            Some((_, retry)) if catalogue_on && is_musicbrainz_or_isrc_uri(&canon) => *retry <= now,
            Some(_) => false,
        };
        if due {
            push_unique_uri(out, seen, limit, canon, kind);
            if out.len() >= limit {
                break;
            }
        }
    }
    Ok(())
}

fn is_musicbrainz_or_isrc_uri(uri: &str) -> bool {
    MusicUri::parse(uri)
        .map(|u| u.is_musicbrainz_or_isrc())
        .unwrap_or(false)
}

fn kind_from_uri(uri: &str) -> &'static str {
    match MusicUri::parse(uri) {
        Ok(MusicUri::Artist { .. }) => "artist",
        Ok(MusicUri::ReleaseGroup { .. }) | Ok(MusicUri::Release { .. }) => "album",
        Ok(MusicUri::Service(link)) => match link.kind {
            pm_model::ids::ServiceLinkKind::Artist => "artist",
            pm_model::ids::ServiceLinkKind::Album => "album",
            _ => "track",
        },
        _ if uri.contains("/artist/") => "artist",
        _ if uri.contains("/release-group/") || uri.contains("/album/") => "album",
        _ => "track",
    }
}

fn dedupe_str_refs(items: &[&str]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for s in items {
        let trimmed = s.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

impl Library {
    /// Persist a Pinakes lookup or resolve outcome and sync the `pinakes_uri_tags` inverted index.
    pub fn upsert_pinakes_card(&self, write: &PinakesCardWrite) -> Result<()> {
        let Some(canonical_uri) = parse_pinakes_uri(&write.uri) else {
            return Ok(());
        };
        let mut conn = self.lock();
        let tx = conn.transaction()?;

        let existing: Option<(String, i64)> = tx
            .query_row(
                "SELECT status, next_retry_at FROM pinakes_tag_cache WHERE uri = ?1",
                params![canonical_uri],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        let labels = dedupe_keep_order(&write.labels);
        let genres = dedupe_keep_order(&write.genres);
        let has_incoming_tags = !labels.is_empty() || !genres.is_empty();
        let incoming_status = CacheStatus::parse(&write.status).unwrap_or(CacheStatus::Error);

        let (status, next_retry_at) = match decide_cache_update(
            existing.as_ref().map(|(s, r)| (s.as_str(), *r)),
            incoming_status,
            has_incoming_tags,
            write.fetched_at,
            write.next_retry_at,
        ) {
            CacheDecision::KeepExisting { next_retry_at } => {
                tx.execute(
                    "UPDATE pinakes_tag_cache SET fetched_at = ?2, next_retry_at = ?3 WHERE uri = ?1",
                    params![canonical_uri, write.fetched_at, next_retry_at],
                )?;
                tx.commit()?;
                return Ok(());
            }
            CacheDecision::Write {
                status,
                next_retry_at,
            } => (status.as_str(), next_retry_at),
        };

        let isrcs = dedupe_keep_order(&write.isrcs);

        // When fresh catalogue `labels` arrive non-empty without new `genres` (e.g. upgrade from
        // stopgap resolve -> catalogue lookup), replace old stopgap genres so stale fallback goes.
        let labels_json = serde_json::to_string(&labels).unwrap_or_else(|_| "[]".into());
        let genres_json = serde_json::to_string(&genres).unwrap_or_else(|_| "[]".into());

        tx.execute(
            "INSERT INTO pinakes_tag_cache(uri, kind, mbid, isrcs_json, labels_json, genres_json, credits_json, status, fetched_at, next_retry_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(uri) DO UPDATE SET
               kind = excluded.kind,
               mbid = COALESCE(excluded.mbid, pinakes_tag_cache.mbid),
               isrcs_json = CASE WHEN excluded.isrcs_json != '[]' THEN excluded.isrcs_json ELSE pinakes_tag_cache.isrcs_json END,
               labels_json = excluded.labels_json,
               genres_json = CASE
                 WHEN excluded.genres_json != '[]' THEN excluded.genres_json
                 WHEN excluded.labels_json != '[]' THEN '[]'
                 WHEN excluded.status IN ('none', 'error') THEN '[]'
                 ELSE pinakes_tag_cache.genres_json
               END,
               credits_json = CASE
                 WHEN excluded.credits_json != '[]' THEN excluded.credits_json
                 WHEN excluded.status IN ('none', 'error') THEN '[]'
                 ELSE pinakes_tag_cache.credits_json
               END,
               status = excluded.status,
               fetched_at = excluded.fetched_at,
               next_retry_at = excluded.next_retry_at",
            params![
                canonical_uri,
                write.kind,
                write.mbid,
                serde_json::to_string(&isrcs).unwrap_or_else(|_| "[]".into()),
                labels_json,
                genres_json,
                serde_json::to_string(&write.credits).unwrap_or_else(|_| "[]".into()),
                status,
                write.fetched_at,
                next_retry_at,
            ],
        )?;

        tx.execute(
            "DELETE FROM pinakes_uri_tags WHERE uri = ?1",
            params![canonical_uri],
        )?;
        let mut all_labels = labels;
        for g in genres {
            if !all_labels.contains(&g) {
                all_labels.push(g);
            }
        }
        {
            let mut ins =
                tx.prepare_cached("INSERT OR IGNORE INTO pinakes_uri_tags(label, uri) VALUES (?1, ?2)")?;
            for label in &all_labels {
                ins.execute(params![label, canonical_uri])?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    /// Re-open tagless cache entries (`none` / `lookup_empty` / `error` / `pending`) and mark
    /// stopgap genre-carrying entries due for refresh when `/v1/info` catalogues change.
    pub fn invalidate_catalogue_cache(&self) -> Result<(u64, u64)> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM pinakes_uri_tags
             WHERE uri IN (
                SELECT uri FROM pinakes_tag_cache
                WHERE status IN ('none', 'lookup_empty', 'error', 'pending')
             )",
            [],
        )?;
        let dropped = tx.execute(
            "DELETE FROM pinakes_tag_cache WHERE status IN ('none', 'lookup_empty', 'error', 'pending')",
            [],
        )? as u64;
        let reset = tx.execute(
            "UPDATE pinakes_tag_cache SET next_retry_at = 0
             WHERE status = 'ok' AND genres_json != '[]'",
            [],
        )? as u64;
        tx.commit()?;
        Ok((dropped, reset))
    }

    /// The node's default Pinakes is another one now: ask it for everything once. Entries without tags
    /// go, those with tags stay on screen and are due, until its answer replaces them.
    pub fn renew_pinakes_cache(&self) -> Result<()> {
        self.invalidate_catalogue_cache()?;
        self.lock()
            .execute("UPDATE pinakes_tag_cache SET next_retry_at = 0", [])?;
        Ok(())
    }

    /// Makes the cards of MusicBrainz recordings due; their tags stay until the answer replaces them.
    pub fn renew_recording_cards(&self) -> Result<()> {
        self.lock().execute(
            "UPDATE pinakes_tag_cache SET next_retry_at = 0
             WHERE uri LIKE 'https://musicbrainz.org/recording/%'",
            [],
        )?;
        Ok(())
    }

    /// Wipe the local Pinakes cache when the configured Pinakes base address changes so results from
    /// the previous server never mix with or hide results from the new server.
    pub fn clear_pinakes_cache(&self) -> Result<u64> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM pinakes_uri_tags", [])?;
        let dropped = tx.execute("DELETE FROM pinakes_tag_cache", [])? as u64;
        tx.commit()?;
        Ok(dropped)
    }

    /// Record a URI that has been opened, played, bookmarked, or tagged so slow resolve/lookup
    /// can inspect it without resolving bulk library files.
    /// `who` must be `""` for the owner and a non-empty key for non-owner listeners.
    #[allow(clippy::too_many_arguments)]
    pub fn mark_wanted_uri(
        &self,
        uri: &str,
        who: &str,
        kind: &str,
        reason: &str,
        mbid: Option<&str>,
        isrc: Option<&str>,
        artist_names: &[&str],
        now: i64,
    ) -> Result<()> {
        let Some(canonical_uri) = parse_pinakes_uri(uri) else {
            return Ok(());
        };
        let norm_who = who.trim();
        let norm_isrc = isrc
            .map(|s| s.trim().to_ascii_uppercase())
            .filter(|s| !s.is_empty());
        let names = dedupe_str_refs(artist_names);
        let names_json = serde_json::to_string(&names).unwrap_or_else(|_| "[]".into());
        self.lock().execute(
            "INSERT INTO pinakes_wanted_uris(uri, who, kind, reason, mbid, isrc, artist_names_json, wanted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(uri, who) DO UPDATE SET
               wanted_at = MAX(pinakes_wanted_uris.wanted_at, excluded.wanted_at),
               mbid = COALESCE(excluded.mbid, pinakes_wanted_uris.mbid),
               isrc = COALESCE(excluded.isrc, pinakes_wanted_uris.isrc),
               artist_names_json = CASE
                 WHEN excluded.artist_names_json != '[]' THEN excluded.artist_names_json
                 ELSE pinakes_wanted_uris.artist_names_json
               END",
            params![
                canonical_uri,
                norm_who,
                kind,
                reason,
                mbid,
                norm_isrc,
                names_json,
                now
            ],
        )?;
        Ok(())
    }

    /// Cache an ISRC -> MusicBrainz recording + artist IDs mapping resolved through the shared gate.
    pub fn upsert_isrc_mb(&self, row: &IsrcMbRow, now: i64, next_retry_at: i64) -> Result<()> {
        let isrc = row.isrc.trim().to_ascii_uppercase();
        if isrc.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO pinakes_isrc_mb(isrc, recording_mbid, artist_mbids_json, artist_names_json, checked_at, next_retry_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(isrc) DO UPDATE SET
               recording_mbid = COALESCE(excluded.recording_mbid, pinakes_isrc_mb.recording_mbid),
               artist_mbids_json = CASE
                 WHEN excluded.artist_mbids_json != '[]' THEN excluded.artist_mbids_json
                 ELSE pinakes_isrc_mb.artist_mbids_json
               END,
               artist_names_json = CASE
                 WHEN excluded.artist_names_json != '[]' THEN excluded.artist_names_json
                 ELSE pinakes_isrc_mb.artist_names_json
               END,
               checked_at = excluded.checked_at,
               next_retry_at = excluded.next_retry_at",
            params![
                isrc,
                row.recording_mbid,
                serde_json::to_string(&row.artist_mbids).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(&row.artist_names).unwrap_or_else(|_| "[]".into()),
                now,
                next_retry_at,
            ],
        )?;
        if !row.artist_mbids.is_empty() {
            tx.execute("DELETE FROM pinakes_isrc_artists WHERE isrc = ?1", params![isrc])?;
            let mut ins = tx.prepare_cached(
                "INSERT OR IGNORE INTO pinakes_isrc_artists(isrc, artist_mbid) VALUES (?1, ?2)",
            )?;
            for aid in &row.artist_mbids {
                let a = aid.trim();
                if !a.is_empty() {
                    ins.execute(params![isrc, a])?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_isrc_mb(&self, isrc: &str) -> Result<Option<IsrcMbRow>> {
        let isrc = isrc.trim().to_ascii_uppercase();
        if isrc.is_empty() {
            return Ok(None);
        }
        let row: Option<(Option<String>, String, String)> = self
            .lock()
            .query_row(
                "SELECT recording_mbid, artist_mbids_json, artist_names_json FROM pinakes_isrc_mb WHERE isrc = ?1",
                params![isrc],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        Ok(row.map(|(rec, artists_j, names_j)| IsrcMbRow {
            isrc,
            recording_mbid: rec,
            artist_mbids: serde_json::from_str(&artists_j).unwrap_or_default(),
            artist_names: serde_json::from_str(&names_j).unwrap_or_default(),
        }))
    }

    /// Wanted ISRCs (from service songs or bookmarks) due for MusicBrainz gate resolution.
    pub fn plan_wanted_isrcs(&self, now: i64, limit: usize) -> Result<(Vec<String>, bool)> {
        if limit == 0 {
            return Ok((Vec::new(), false));
        }
        let conn = self.lock();
        let cap = limit.saturating_add(1);
        let mut stmt = conn.prepare(
            "SELECT DISTINCT src.isrc FROM (
                SELECT UPPER(TRIM(w.isrc)) AS isrc FROM pinakes_wanted_uris w
                WHERE w.isrc IS NOT NULL AND TRIM(w.isrc) != ''
                UNION
                SELECT UPPER(REPLACE(w.uri, 'https://musicbrainz.org/isrc/', '')) AS isrc
                FROM pinakes_wanted_uris w
                WHERE w.uri LIKE 'https://musicbrainz.org/isrc/%'
                UNION
                SELECT UPPER(REPLACE(b.uri, 'https://musicbrainz.org/isrc/', '')) AS isrc
                FROM bookmarks b
                WHERE b.deleted = 0 AND b.uri LIKE 'https://musicbrainz.org/isrc/%'
                UNION
                SELECT UPPER(REPLACE(t.uri, 'https://musicbrainz.org/isrc/', '')) AS isrc
                FROM tags t
                WHERE t.deleted = 0 AND t.uri LIKE 'https://musicbrainz.org/isrc/%'
             ) src
             LEFT JOIN pinakes_isrc_mb m ON m.isrc = src.isrc
             WHERE m.isrc IS NULL OR m.next_retry_at <= ?1
             LIMIT ?2",
        )?;
        let mut out: Vec<String> = stmt
            .query_map(params![now, cap as i64], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        let has_more = out.len() > limit;
        out.truncate(limit);
        Ok((out, has_more))
    }

    /// Unseen (or due) URIs for `POST /v1/resources/lookup` in priority order:
    /// wanted -> ISRC-mapped MBIDs -> artists -> albums -> tagged/bookmarked -> library tracks.
    /// Returns `(uris, has_more)` using `limit + 1` after deduplication so duplicates never trigger
    /// an artificial 15-minute idle sleep.
    pub fn plan_bulk_lookup(
        &self,
        now: i64,
        limit: usize,
        catalogue_on: bool,
    ) -> Result<(Vec<(String, String)>, bool)> {
        if limit == 0 {
            return Ok((Vec::new(), false));
        }
        let conn = self.lock();
        let cap = limit.saturating_add(1);
        let mut out: Vec<(String, String)> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mb_due = if catalogue_on {
            "(c.uri IS NULL OR c.next_retry_at <= ?1)"
        } else {
            "c.uri IS NULL"
        };
        let lib_rec_due = if catalogue_on {
            "(c.uri IS NULL OR c.next_retry_at <= ?1)"
        } else {
            "(c.uri IS NULL OR (c.status IN ('ok', 'error') AND c.next_retry_at <= ?1))"
        };
        let wanted_due = if catalogue_on {
            "(c.uri IS NULL OR (c.next_retry_at <= ?1 AND (w.uri LIKE 'https://musicbrainz.org/%' OR w.uri LIKE 'https://beta.musicbrainz.org/%' OR w.uri LIKE 'http://musicbrainz.org/%' OR w.uri LIKE 'http://beta.musicbrainz.org/%')))"
        } else {
            "c.uri IS NULL"
        };

        // 1. Wanted URIs not in cache (or due), owner prioritized ahead of guest
        {
            let sql_lim = (cap.saturating_sub(out.len()).saturating_add(seen.len()))
                .saturating_mul(2)
                .max(cap) as i64;
            let mut stmt = conn.prepare(&format!(
                "SELECT w.uri, w.kind FROM pinakes_wanted_uris w
                 LEFT JOIN pinakes_tag_cache c ON c.uri = w.uri
                 WHERE (w.uri LIKE 'https://%' OR w.uri LIKE 'http://%')
                   AND {wanted_due}
                 GROUP BY w.uri
                 ORDER BY MAX(w.who = '') DESC, MAX(w.wanted_at) DESC
                 LIMIT ?2"
            ))?;
            for row in stmt.query_map(params![now, sql_lim], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })? {
                let (u, k) = row?;
                if let Some(canon) = parse_pinakes_uri(&u) {
                    push_unique_uri(&mut out, &mut seen, cap, canon, &k);
                }
            }
        }
        if out.len() >= cap {
            out.truncate(limit);
            return Ok((out, true));
        }

        // 2. Resolved service ISRCs -> MusicBrainz recording & artist URIs (indexed, no JSON scan)
        {
            let rem = (cap - out.len() + seen.len()) as i64;
            let mut stmt = conn.prepare(&format!(
                "SELECT DISTINCT 'https://musicbrainz.org/recording/' || m.recording_mbid AS uri
                 FROM pinakes_isrc_mb m
                 LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/recording/' || m.recording_mbid)
                 WHERE m.recording_mbid IS NOT NULL
                   AND {lib_rec_due}
                 LIMIT ?2"
            ))?;
            for row in stmt.query_map(params![now, rem], |r| r.get::<_, String>(0))? {
                if let Some(canon) = parse_pinakes_uri(&row?) {
                    push_unique_uri(&mut out, &mut seen, cap, canon, "track");
                }
            }
            if out.len() < cap {
                let rem = (cap - out.len() + seen.len()) as i64;
                let mut astmt = conn.prepare(&format!(
                    "SELECT DISTINCT 'https://musicbrainz.org/artist/' || ia.artist_mbid AS uri
                     FROM pinakes_isrc_artists ia
                     LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/artist/' || ia.artist_mbid)
                     WHERE {lib_rec_due}
                     LIMIT ?2"
                ))?;
                for row in astmt.query_map(params![now, rem], |r| r.get::<_, String>(0))? {
                    if let Some(canon) = parse_pinakes_uri(&row?) {
                        push_unique_uri(&mut out, &mut seen, cap, canon, "artist");
                    }
                }
            }
        }
        if out.len() >= cap {
            out.truncate(limit);
            return Ok((out, true));
        }

        // 3. Artists (LEFT JOIN pinakes_tag_cache)
        {
            let rem = (cap - out.len() + seen.len()) as i64;
            let mut stmt = conn.prepare(&format!(
                "SELECT 'https://musicbrainz.org/artist/' || src.mbid AS uri
                 FROM (
                    SELECT mbid FROM artists WHERE mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'artist' AND mbid IS NOT NULL
                 ) src
                 LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/artist/' || src.mbid)
                 WHERE {mb_due}
                 LIMIT ?2"
            ))?;
            for row in stmt.query_map(params![now, rem], |r| r.get::<_, String>(0))? {
                if let Some(canon) = parse_pinakes_uri(&row?) {
                    push_unique_uri(&mut out, &mut seen, cap, canon, "artist");
                }
            }
        }
        if out.len() >= cap {
            out.truncate(limit);
            return Ok((out, true));
        }

        // 4. Albums (release-group MBIDs, LEFT JOIN)
        {
            let rem = (cap - out.len() + seen.len()) as i64;
            let mut stmt = conn.prepare(&format!(
                "SELECT 'https://musicbrainz.org/release-group/' || src.mbid AS uri
                 FROM (
                    SELECT release_group_mbid AS mbid FROM albums WHERE release_group_mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'album' AND mbid IS NOT NULL
                 ) src
                 LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/release-group/' || src.mbid)
                 WHERE {mb_due}
                 LIMIT ?2"
            ))?;
            for row in stmt.query_map(params![now, rem], |r| r.get::<_, String>(0))? {
                if let Some(canon) = parse_pinakes_uri(&row?) {
                    push_unique_uri(&mut out, &mut seen, cap, canon, "album");
                }
            }
        }
        if out.len() >= cap {
            out.truncate(limit);
            return Ok((out, true));
        }

        // 5. Tagged and bookmarked music URIs (canonicalized in Rust before checking cache)
        plan_tagged_bookmarked_uris(&conn, now, cap, false, catalogue_on, &mut seen, &mut out)?;
        if out.len() >= cap {
            out.truncate(limit);
            return Ok((out, true));
        }

        // 6. Library recordings (by the ID in the tags, then by identification)
        for sql in library_recordings_sql(lib_rec_due) {
            if out.len() >= cap {
                break;
            }
            let rem = (cap - out.len() + seen.len()) as i64;
            let mut stmt = conn.prepare(&sql)?;
            for row in stmt.query_map(params![now, rem], |r| r.get::<_, String>(0))? {
                if let Some(canon) = parse_pinakes_uri(&row?) {
                    push_unique_uri(&mut out, &mut seen, cap, canon, "track");
                }
            }
        }

        let has_more = out.len() > limit;
        out.truncate(limit);
        Ok((out, has_more))
    }

    /// Each MusicBrainz recording of the library's songs (the ID in the tags, or a sure
    /// identification) with the ISRC in the file's tags.
    pub fn recordings_with_isrc(&self) -> Result<Vec<(String, Option<String>)>> {
        let conn = self.lock();
        let mut out = Vec::new();
        for sql in [
            "SELECT t.recording_mbid, t.isrc FROM tracks t WHERE t.recording_mbid IS NOT NULL".to_string(),
            format!(
                "SELECT substr(t.canonical_uri, 35), t.isrc FROM tracks t WHERE {}",
                identified_recording()
            ),
        ] {
            let mut q = conn.prepare(&sql)?;
            for row in q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))? {
                out.push(row?);
            }
        }
        Ok(out)
    }

    /// URIs eligible for slow `POST /v1/resolve` (stopgap when MusicBrainz catalogue is off,
    /// or non-MB service URLs). Never queues bulk library recordings.
    pub fn next_resolve_candidates(
        &self,
        now: i64,
        limit: usize,
        catalogue_on: bool,
    ) -> Result<Vec<(String, String)>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.lock();
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let due_cond = "(c.uri IS NULL OR c.status = 'lookup_empty' OR c.next_retry_at <= ?1)";
        let wanted_mb_filter = if catalogue_on {
            "AND w.uri NOT LIKE 'https://musicbrainz.org/%'
             AND w.uri NOT LIKE 'https://beta.musicbrainz.org/%'
             AND w.uri NOT LIKE 'http://musicbrainz.org/%'
             AND w.uri NOT LIKE 'http://beta.musicbrainz.org/%'"
        } else {
            ""
        };

        // 1. Explicitly wanted URIs (owner prioritized ahead of guests)
        {
            let sql_lim = (limit.saturating_mul(4)) as i64;
            let mut stmt = conn.prepare(&format!(
                "SELECT w.uri, w.kind FROM pinakes_wanted_uris w
                 LEFT JOIN pinakes_tag_cache c ON c.uri = w.uri
                 WHERE (w.uri LIKE 'https://%' OR w.uri LIKE 'http://%')
                   {wanted_mb_filter}
                   AND {due_cond}
                 ORDER BY (w.who = '') DESC, w.wanted_at DESC
                 LIMIT ?2"
            ))?;
            for row in stmt.query_map(params![now, sql_lim], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })? {
                let (u, k) = row?;
                let Some(canon) = parse_pinakes_uri(&u) else {
                    continue;
                };
                if catalogue_on && is_musicbrainz_or_isrc_uri(&canon) {
                    continue;
                }
                push_unique_uri(&mut out, &mut seen, limit, canon, &k);
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }

        // 2. Tags and bookmarks (canonicalized before checking cache)
        plan_tagged_bookmarked_uris(&conn, now, limit, true, catalogue_on, &mut seen, &mut out)?;
        if out.len() >= limit {
            return Ok(out);
        }

        // When Pinakes has the MusicBrainz catalogue enabled, MB artists/albums/recordings arrive
        // through `lookup` outside the resolve budget.
        if catalogue_on {
            return Ok(out);
        }

        // 3. Albums (`release-group/<mbid>`)
        {
            let rem = (limit - out.len()) as i64;
            let mut stmt = conn.prepare(&format!(
                "SELECT 'https://musicbrainz.org/release-group/' || src.mbid AS uri
                 FROM (
                    SELECT release_group_mbid AS mbid FROM albums WHERE release_group_mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'album' AND mbid IS NOT NULL
                 ) src
                 LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/release-group/' || src.mbid)
                 WHERE {due_cond}
                 LIMIT ?2"
            ))?;
            for row in stmt.query_map(params![now, rem], |r| r.get::<_, String>(0))? {
                if let Some(canon) = parse_pinakes_uri(&row?) {
                    push_unique_uri(&mut out, &mut seen, limit, canon, "album");
                }
            }
        }
        if out.len() >= limit {
            return Ok(out);
        }

        // 4. Artists (`artist/<mbid>`)
        {
            let rem = (limit - out.len()) as i64;
            let mut stmt = conn.prepare(&format!(
                "SELECT 'https://musicbrainz.org/artist/' || src.mbid AS uri
                 FROM (
                    SELECT mbid FROM artists WHERE mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'artist' AND mbid IS NOT NULL
                 ) src
                 LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/artist/' || src.mbid)
                 WHERE {due_cond}
                 LIMIT ?2"
            ))?;
            for row in stmt.query_map(params![now, rem], |r| r.get::<_, String>(0))? {
                if let Some(canon) = parse_pinakes_uri(&row?) {
                    push_unique_uri(&mut out, &mut seen, limit, canon, "artist");
                }
            }
        }

        Ok(out)
    }

    fn cached_rows_for_uris(&self, uris: &[String]) -> Result<HashMap<String, CachedRow>> {
        if uris.is_empty() {
            return Ok(HashMap::new());
        }
        let conn = self.lock();
        let mut out = HashMap::new();
        for chunk in uris.chunks(500) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut stmt = conn.prepare(&format!(
                "SELECT uri, labels_json, genres_json, credits_json
                 FROM pinakes_tag_cache
                 WHERE uri IN ({placeholders}) AND status = 'ok'"
            ))?;
            for row in stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })? {
                let (uri, labels, genres, credits) = row?;
                out.insert(uri.clone(), parse_cached_row(uri, labels, genres, credits));
            }
        }
        Ok(out)
    }

    /// Collect MB recording/artist URIs mapped from an ISRC via MusicBrainz gate without mixing
    /// artist sources ahead of album sources.
    fn resolve_isrc_mb_sources(
        &self,
        isrc: &str,
        song_uris: &mut Vec<String>,
        artist_uris: &mut Vec<String>,
        extra_artist_names: &mut Vec<String>,
    ) {
        if let Ok(Some(m)) = self.get_isrc_mb(isrc) {
            if let Some(rec) = m.recording_mbid {
                let u = recording_uri(&rec);
                if !song_uris.contains(&u) {
                    song_uris.push(u);
                }
            }
            for aid in m.artist_mbids {
                let u = artist_uri(&aid);
                if !artist_uris.contains(&u) {
                    artist_uris.push(u);
                }
            }
            for name in m.artist_names {
                if !extra_artist_names.contains(&name) {
                    extra_artist_names.push(name);
                }
            }
        }
    }

    /// Suggested tags for a library track, strictly ordered song -> album -> artist.
    pub fn suggested_tags_for_track(&self, track_id: TrackId) -> Result<Vec<SuggestedTag>> {
        let Some(track) = self.get_track(track_id)? else {
            return Ok(Vec::new());
        };
        let mut song_uris: Vec<String> = Vec::new();
        let mut album_uris: Vec<String> = Vec::new();
        let mut artist_uris: Vec<String> = Vec::new();
        let mut isrc_artist_uris: Vec<String> = Vec::new();
        let mut artist_names: Vec<String> = Vec::with_capacity(track.artists.len() + 2);

        if let Some(mbid) = track.recording() {
            song_uris.push(recording_uri(&mbid.to_string()));
        }
        if let Some(isrc) = track.isrc.as_ref() {
            if let Some(u) = isrc_uri(&isrc.to_string()) {
                if !song_uris.contains(&u) {
                    song_uris.push(u);
                }
            }
            self.resolve_isrc_mb_sources(
                isrc.as_str(),
                &mut song_uris,
                &mut isrc_artist_uris,
                &mut artist_names,
            );
        }
        if let Some(album) = &track.album {
            if let Some(rg) = album.release_group_mbid {
                album_uris.push(release_group_uri(&rg.to_string()));
            } else if let Some(aid) = album.id {
                if let Some(m) = self.album_match(aid)? {
                    album_uris.push(release_group_uri(&m.mbid.to_string()));
                }
            }
            if let Some(aa) = album.album_artist.as_ref() {
                artist_names.push(aa.clone());
            }
        }
        for a in &track.artists {
            artist_names.push(a.name.clone());
            if let Some(mbid) = a.mbid {
                let u = artist_uri(&mbid.to_string());
                if !artist_uris.contains(&u) {
                    artist_uris.push(u);
                }
            } else if let Some(aid) = a.id {
                if let Some(m) = self.artist_match(aid)? {
                    let u = artist_uri(&m.mbid.to_string());
                    if !artist_uris.contains(&u) {
                        artist_uris.push(u);
                    }
                }
            }
        }
        for u in isrc_artist_uris {
            if !artist_uris.contains(&u) {
                artist_uris.push(u);
            }
        }

        let mut sources: Vec<(&'static str, String)> =
            Vec::with_capacity(song_uris.len() + album_uris.len() + artist_uris.len());
        let mut seen_uris: HashSet<String> = HashSet::new();
        for u in song_uris {
            if seen_uris.insert(u.clone()) {
                sources.push(("song", u));
            }
        }
        for u in album_uris {
            if seen_uris.insert(u.clone()) {
                sources.push(("album", u));
            }
        }
        for u in artist_uris {
            if seen_uris.insert(u.clone()) {
                sources.push(("artist", u));
            }
        }

        let uris: Vec<String> = sources.iter().map(|(_, u)| u.clone()).collect();
        let rows = self.cached_rows_for_uris(&uris)?;
        let artist_refs: Vec<&str> = artist_names.iter().map(String::as_str).collect();
        Ok(collect_ordered_tags(&sources, &rows, &artist_refs))
    }

    /// Suggested tags for a library album (`album` -> `artist`).
    pub fn suggested_tags_for_album(&self, album_id: i64) -> Result<Vec<SuggestedTag>> {
        let Some(album) = self.get_album(album_id)? else {
            return Ok(Vec::new());
        };
        let mut sources: Vec<(&'static str, String)> = Vec::new();
        if let Some(rg) = album.release_group_mbid {
            sources.push(("album", release_group_uri(&rg.to_string())));
        } else if let Some(m) = self.album_match(album_id)? {
            sources.push(("album", release_group_uri(&m.mbid.to_string())));
        }
        let tracks = self.album_tracks(album_id)?;
        let mut artist_names: Vec<String> = Vec::new();
        if let Some(aa) = &album.album_artist {
            artist_names.push(aa.clone());
        }
        let mut seen_artist_ids = HashSet::new();
        for t in tracks {
            for a in t.artists {
                artist_names.push(a.name.clone());
                if let Some(mbid) = a.mbid {
                    sources.push(("artist", artist_uri(&mbid.to_string())));
                } else if let Some(aid) = a.id {
                    if seen_artist_ids.insert(aid) {
                        if let Some(m) = self.artist_match(aid)? {
                            sources.push(("artist", artist_uri(&m.mbid.to_string())));
                        }
                    }
                }
            }
        }
        let uris: Vec<String> = sources.iter().map(|(_, u)| u.clone()).collect();
        let rows = self.cached_rows_for_uris(&uris)?;
        let artist_refs: Vec<&str> = artist_names.iter().map(String::as_str).collect();
        Ok(collect_ordered_tags(&sources, &rows, &artist_refs))
    }

    /// Look up one artist's name by MBID via the indexed `artists(mbid)` lookup.
    pub fn artist_name_by_mbid(&self, mbid: &str) -> Result<Option<String>> {
        Ok(self
            .lock()
            .query_row(
                "SELECT name FROM artists WHERE mbid = ?1 LIMIT 1",
                params![mbid.trim()],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Suggested tags for a library artist (`artist`).
    pub fn suggested_tags_for_artist(&self, artist_id: i64) -> Result<Vec<SuggestedTag>> {
        let name: Option<String> = self
            .lock()
            .query_row(
                "SELECT name FROM artists WHERE id = ?1",
                params![artist_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(name) = name else {
            return Ok(Vec::new());
        };
        let Some(m) = self.artist_match(artist_id)? else {
            return Ok(Vec::new());
        };
        let uri = artist_uri(&m.mbid.to_string());
        let rows = self.cached_rows_for_uris(std::slice::from_ref(&uri))?;
        let sources = [("artist", uri)];
        Ok(collect_ordered_tags(&sources, &rows, &[name.as_str()]))
    }

    /// Suggested tags for any URI (such as a service song or album) plus optional ISRC-resolved
    /// MusicBrainz IDs (`song` -> `album` -> `artist`).
    pub fn suggested_tags_for_sources(
        &self,
        base_sources: &[(&'static str, String)],
        artist_names: &[&str],
    ) -> Result<Vec<SuggestedTag>> {
        let mut song_uris: Vec<String> = Vec::new();
        let mut album_uris: Vec<String> = Vec::new();
        let mut artist_uris: Vec<String> = Vec::new();
        for (from, u) in base_sources {
            let Some(canon) = parse_pinakes_uri(u) else {
                continue;
            };
            match *from {
                "song" => song_uris.push(canon),
                "album" => album_uris.push(canon),
                _ => artist_uris.push(canon),
            }
        }
        let mut extra_artists: Vec<String> = artist_names.iter().map(|s| (*s).to_string()).collect();
        let mut isrcs_to_check: Vec<String> = Vec::new();
        {
            let conn = self.lock();
            for (_, u) in base_sources {
                if let Some(canon) = parse_pinakes_uri(u) {
                    if let Some(code) = canon.strip_prefix("https://musicbrainz.org/isrc/") {
                        isrcs_to_check.push(code.to_ascii_uppercase());
                    } else if let Ok(Some((code, stored_names_j))) = conn
                        .query_row(
                            "SELECT isrc, artist_names_json FROM pinakes_wanted_uris
                             WHERE uri = ?1 AND (isrc IS NOT NULL OR artist_names_json != '[]')
                             ORDER BY (who = '') DESC, wanted_at DESC LIMIT 1",
                            params![canon],
                            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?)),
                        )
                        .optional()
                    {
                        if let Some(c) = code {
                            isrcs_to_check.push(c);
                        }
                        if let Ok(names) = serde_json::from_str::<Vec<String>>(&stored_names_j) {
                            for n in names {
                                if !extra_artists.contains(&n) {
                                    extra_artists.push(n);
                                }
                            }
                        }
                    }
                }
            }
        }
        let mut isrc_artist_uris: Vec<String> = Vec::new();
        for code in isrcs_to_check {
            self.resolve_isrc_mb_sources(&code, &mut song_uris, &mut isrc_artist_uris, &mut extra_artists);
        }
        for u in isrc_artist_uris {
            if !artist_uris.contains(&u) {
                artist_uris.push(u);
            }
        }
        let mut sources: Vec<(&'static str, String)> =
            Vec::with_capacity(song_uris.len() + album_uris.len() + artist_uris.len());
        let mut seen_uris: HashSet<String> = HashSet::new();
        for u in song_uris {
            if seen_uris.insert(u.clone()) {
                sources.push(("song", u));
            }
        }
        for u in album_uris {
            if seen_uris.insert(u.clone()) {
                sources.push(("album", u));
            }
        }
        for u in artist_uris {
            if seen_uris.insert(u.clone()) {
                sources.push(("artist", u));
            }
        }
        let uris: Vec<String> = sources.iter().map(|(_, u)| u.clone()).collect();
        let rows = self.cached_rows_for_uris(&uris)?;
        let artist_refs: Vec<&str> = extra_artists.iter().map(String::as_str).collect();
        Ok(collect_ordered_tags(&sources, &rows, &artist_refs))
    }

    /// URIs in `pinakes_uri_tags` sharing any normalized label in `labels`, ordered by overlap count.
    pub fn uris_sharing_suggested_labels(
        &self,
        labels: &[String],
        limit: usize,
    ) -> Result<Vec<(String, usize)>> {
        let mut clean: Vec<String> = Vec::new();
        for l in labels {
            let trimmed = pm_model::text::hyphenate_tag_label(l);
            if !trimmed.is_empty() && !clean.contains(&trimmed) {
                clean.push(trimmed);
            }
        }
        clean.truncate(20);
        if clean.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let ph = std::iter::repeat_n("?", clean.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT uri, COUNT(DISTINCT label) AS hits FROM pinakes_uri_tags
             WHERE label IN ({ph})
             GROUP BY uri
             ORDER BY hits DESC
             LIMIT ?{}",
            clean.len() + 1
        );
        let conn = self.lock();
        let mut stmt = conn.prepare(&sql)?;
        let mut params_vec: Vec<rusqlite::types::Value> =
            clean.into_iter().map(rusqlite::types::Value::Text).collect();
        params_vec.push(rusqlite::types::Value::Integer(limit as i64));
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params_vec), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Search library track IDs matching suggested labels via the `pinakes_uri_tags` index.
    /// Chunks `IN (...)` queries and batch-loads artist names so 20k-song queries stay fast.
    pub fn search_tracks_by_suggested_tags(
        &self,
        labels: &[String],
        match_all: bool,
        limit: usize,
    ) -> Result<Vec<(i64, Vec<String>)>> {
        if labels.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let wanted: Vec<String> = labels
            .iter()
            .map(|l| l.trim().trim_start_matches('#').to_lowercase())
            .filter(|l| !l.is_empty())
            .collect();
        if wanted.is_empty() {
            return Ok(Vec::new());
        }

        let conn = self.lock();
        let mut rec_labels: HashMap<String, Vec<String>> = HashMap::new();
        let mut isrc_labels: HashMap<String, Vec<String>> = HashMap::new();
        let mut rg_labels: HashMap<String, Vec<String>> = HashMap::new();
        let mut ar_labels: HashMap<String, Vec<String>> = HashMap::new();

        for chunk in wanted.chunks(500) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut stmt = conn.prepare(&format!(
                "SELECT uri, label FROM pinakes_uri_tags WHERE label IN ({placeholders})"
            ))?;
            for row in stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })? {
                let (uri, label) = row?;
                if let Some(id) = uri.strip_prefix("https://musicbrainz.org/recording/") {
                    rec_labels.entry(id.to_string()).or_default().push(label);
                } else if let Some(isrc) = uri.strip_prefix("https://musicbrainz.org/isrc/") {
                    isrc_labels
                        .entry(isrc.to_ascii_uppercase())
                        .or_default()
                        .push(label);
                } else if let Some(id) = uri.strip_prefix("https://musicbrainz.org/release-group/") {
                    rg_labels.entry(id.to_string()).or_default().push(label);
                } else if let Some(id) = uri.strip_prefix("https://musicbrainz.org/artist/") {
                    ar_labels.entry(id.to_string()).or_default().push(label);
                }
            }
        }

        #[derive(Default)]
        struct TrackMatches(Vec<String>, Vec<String>, Vec<String>);
        let mut by_track: HashMap<i64, TrackMatches> = HashMap::new();
        let push_label = |dst: &mut Vec<String>, items: &[String]| {
            for item in items {
                if !dst.contains(item) {
                    dst.push(item.clone());
                }
            }
        };

        // 1. Direct recording matches
        if !rec_labels.is_empty() {
            let ids: Vec<String> = rec_labels.keys().cloned().collect();
            for (tid, mbid) in tracks_of_recordings(&conn, &ids)? {
                if let Some(lbls) = rec_labels.get(&mbid) {
                    push_label(&mut by_track.entry(tid).or_default().0, lbls);
                }
            }
        }

        // 2. Direct ISRC matches
        if !isrc_labels.is_empty() {
            let ids: Vec<&String> = isrc_labels.keys().collect();
            for chunk in ids.chunks(500) {
                let ph = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let mut q = conn.prepare(&format!(
                    "SELECT id, UPPER(TRIM(isrc)) FROM tracks WHERE isrc IS NOT NULL AND UPPER(TRIM(isrc)) IN ({ph})"
                ))?;
                for row in q.query_map(rusqlite::params_from_iter(chunk.iter().copied()), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (tid, isrc) = row?;
                    if let Some(lbls) = isrc_labels.get(&isrc) {
                        push_label(&mut by_track.entry(tid).or_default().0, lbls);
                    }
                }
            }
        }

        // 3. Album release-group matches
        if !rg_labels.is_empty() {
            let ids: Vec<&String> = rg_labels.keys().collect();
            let mut mb_match_keys: HashMap<String, Vec<String>> = HashMap::new();
            for chunk in ids.chunks(500) {
                let ph = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let mut q = conn.prepare(&format!(
                    "SELECT t.id, al.release_group_mbid FROM tracks t
                     JOIN albums al ON al.id = t.album_id
                     WHERE al.release_group_mbid IN ({ph})"
                ))?;
                for row in q.query_map(rusqlite::params_from_iter(chunk.iter().copied()), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (tid, rg) = row?;
                    if let Some(lbls) = rg_labels.get(&rg) {
                        push_label(&mut by_track.entry(tid).or_default().1, lbls);
                    }
                }
                let mut mq = conn.prepare(&format!(
                    "SELECT key, mbid FROM mb_matches WHERE kind = 'album' AND mbid IN ({ph})"
                ))?;
                for row in mq.query_map(rusqlite::params_from_iter(chunk.iter().copied()), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (key, mbid) = row?;
                    if let Some(lbls) = rg_labels.get(&mbid) {
                        push_label(mb_match_keys.entry(key).or_default(), lbls);
                    }
                }
            }
            if !mb_match_keys.is_empty() {
                let mut al_stmt = conn.prepare(
                    "SELECT al.id, al.title,
                            COALESCE(al.album_artist, (SELECT a.name FROM tracks t
                                JOIN track_artists ta ON ta.track_id = t.id JOIN artists a ON a.id = ta.artist_id
                                WHERE t.album_id = al.id ORDER BY t.disc_no, t.track_no, ta.position LIMIT 1), ''),
                            (SELECT COUNT(*) FROM tracks t WHERE t.album_id = al.id)
                     FROM albums al WHERE al.release_group_mbid IS NULL",
                )?;
                let mut matched_albums: Vec<(i64, Vec<String>)> = Vec::new();
                for row in al_stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, u32>(3)?,
                    ))
                })? {
                    let (aid, title, artist, count) = row?;
                    let key = crate::matching::album_key(&title, &artist, count.into());
                    if let Some(lbls) = mb_match_keys.get(&key) {
                        matched_albums.push((aid, lbls.clone()));
                    }
                }
                for (aid, lbls) in matched_albums {
                    let mut tq = conn.prepare_cached("SELECT id FROM tracks WHERE album_id = ?1")?;
                    for tid in tq.query_map(params![aid], |r| r.get::<_, i64>(0))? {
                        push_label(&mut by_track.entry(tid?).or_default().1, &lbls);
                    }
                }
            }
        }

        // 4. Artist MBID matches
        if !ar_labels.is_empty() {
            let ids: Vec<&String> = ar_labels.keys().collect();
            let mut mb_match_keys: HashMap<String, Vec<String>> = HashMap::new();
            for chunk in ids.chunks(500) {
                let ph = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let mut q = conn.prepare(&format!(
                    "SELECT ta.track_id, a.mbid FROM artists a
                     JOIN track_artists ta ON ta.artist_id = a.id
                     WHERE a.mbid IN ({ph})"
                ))?;
                for row in q.query_map(rusqlite::params_from_iter(chunk.iter().copied()), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (tid, mbid) = row?;
                    if let Some(lbls) = ar_labels.get(&mbid) {
                        push_label(&mut by_track.entry(tid).or_default().2, lbls);
                    }
                }
                let mut mq = conn.prepare(&format!(
                    "SELECT key, mbid FROM mb_matches WHERE kind = 'artist' AND mbid IN ({ph})"
                ))?;
                for row in mq.query_map(rusqlite::params_from_iter(chunk.iter().copied()), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (key, mbid) = row?;
                    if let Some(lbls) = ar_labels.get(&mbid) {
                        push_label(mb_match_keys.entry(key).or_default(), lbls);
                    }
                }
            }
            if !mb_match_keys.is_empty() {
                let mut ar_stmt = conn.prepare("SELECT id, name FROM artists WHERE mbid IS NULL")?;
                let mut matched_artists: Vec<(i64, Vec<String>)> = Vec::new();
                for row in ar_stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
                    let (aid, name) = row?;
                    let key = plain_name(&name);
                    if let Some(lbls) = mb_match_keys.get(&key) {
                        matched_artists.push((aid, lbls.clone()));
                    }
                }
                for (aid, lbls) in matched_artists {
                    let mut tq =
                        conn.prepare_cached("SELECT track_id FROM track_artists WHERE artist_id = ?1")?;
                    for tid in tq.query_map(params![aid], |r| r.get::<_, i64>(0))? {
                        push_label(&mut by_track.entry(tid?).or_default().2, &lbls);
                    }
                }
            }
        }

        if by_track.is_empty() {
            return Ok(Vec::new());
        }

        // Pre-rank tracks BEFORE batch-loading artist names so huge match sets filter minimal rows cleanly.
        let mut pre: Vec<(i64, u8, TrackMatches)> = by_track
            .into_iter()
            .filter_map(|(tid, m)| {
                let rank = if !m.0.is_empty() {
                    0
                } else if !m.1.is_empty() {
                    1
                } else {
                    2
                };
                if match_all {
                    let all_ok = wanted
                        .iter()
                        .all(|w| m.0.contains(w) || m.1.contains(w) || m.2.contains(w));
                    if !all_ok {
                        return None;
                    }
                }
                Some((tid, rank, m))
            })
            .collect();
        pre.sort_by_key(|(tid, rank, _)| (*rank, *tid));

        // Incrementally load artist names (track artists + album_artist) ONLY for the slice needed
        // so broad labels matching all 20,000 tracks still stop right after filling `limit`.
        let chunk_size = limit.saturating_mul(2).clamp(64, 256);
        let mut out = Vec::with_capacity(limit.min(pre.len()));
        for chunk in pre.chunks(chunk_size) {
            let tids: Vec<i64> = chunk.iter().map(|(tid, _, _)| *tid).collect();
            let ph = std::iter::repeat_n("?", tids.len()).collect::<Vec<_>>().join(",");
            let mut track_artists: HashMap<i64, Vec<String>> = HashMap::new();
            {
                let mut aq = conn.prepare(&format!(
                    "SELECT ta.track_id, a.name FROM track_artists ta
                     JOIN artists a ON a.id = ta.artist_id
                     WHERE ta.track_id IN ({ph})"
                ))?;
                for row in aq.query_map(rusqlite::params_from_iter(tids.iter()), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (tid, name) = row?;
                    track_artists.entry(tid).or_default().push(name);
                }
                let mut alq = conn.prepare(&format!(
                    "SELECT t.id, al.album_artist FROM tracks t
                     JOIN albums al ON al.id = t.album_id
                     WHERE t.id IN ({ph}) AND al.album_artist IS NOT NULL AND TRIM(al.album_artist) != ''"
                ))?;
                for row in alq.query_map(rusqlite::params_from_iter(tids.iter()), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (tid, name) = row?;
                    let list = track_artists.entry(tid).or_default();
                    if !list.contains(&name) {
                        list.push(name);
                    }
                }
            }

            for (tid, _, m) in chunk {
                let empty_names = Vec::new();
                let names = track_artists.get(tid).unwrap_or(&empty_names);
                let name_refs: Vec<&str> = names.iter().map(String::as_str).collect();
                let mut combined = Vec::new();
                for list in [&m.0, &m.1, &m.2] {
                    for l in list {
                        if !is_artist_name_label(l, &name_refs) && !combined.contains(l) {
                            combined.push(l.clone());
                        }
                    }
                }
                if combined.is_empty() {
                    continue;
                }
                if match_all && !wanted.iter().all(|w| combined.contains(w)) {
                    continue;
                }
                out.push((*tid, combined));
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
        Ok(out)
    }

    /// Owner wanted / tagged (and optionally owner bookmarked) service track URIs matching suggested
    /// labels, deduplicated against local library tracks and across URIs sharing MBID/ISRC.
    pub fn search_wanted_uris_by_suggested_tags(
        &self,
        labels: &[String],
        match_all: bool,
        owner: bool,
        include_bookmarks: bool,
    ) -> Result<Vec<WantedTagMatch>> {
        if !owner || labels.is_empty() {
            return Ok(Vec::new());
        }
        let wanted: Vec<String> = labels
            .iter()
            .map(|l| l.trim().trim_start_matches('#').to_lowercase())
            .filter(|l| !l.is_empty())
            .collect();
        if wanted.is_empty() {
            return Ok(Vec::new());
        }

        #[derive(Default)]
        struct Candidate {
            labels: Vec<String>,
            mbid: Option<String>,
            isrcs: Vec<String>,
            artist_names: Vec<String>,
        }
        fn push_isrc(list: &mut Vec<String>, raw: &str) {
            let up = raw.trim().to_ascii_uppercase();
            if !up.is_empty() && !list.contains(&up) {
                list.push(up);
            }
        }

        let conn = self.lock();
        let bookmark_direct = if include_bookmarks {
            "UNION
             SELECT DISTINCT pt.uri AS w_uri, pt.label,
                    w.mbid AS w_mbid, COALESCE(w.isrc, '') AS w_isrc, im.recording_mbid AS im_rec,
                    COALESCE(w.artist_names_json, '[]') AS w_artists, COALESCE(im.artist_names_json, '[]') AS im_artists
             FROM pinakes_uri_tags pt
             JOIN bookmarks b ON b.uri = pt.uri AND b.deleted = 0
             LEFT JOIN pinakes_wanted_uris w ON w.uri = b.uri AND w.who = '' AND w.kind = 'track'
             LEFT JOIN pinakes_isrc_mb im ON im.isrc = w.isrc
             WHERE pt.label IN ({ph})
               AND (pt.uri LIKE 'https://%' OR pt.uri LIKE 'http://%')
               AND pt.uri NOT LIKE 'https://musicbrainz.org/release-group/%'
               AND pt.uri NOT LIKE 'https://musicbrainz.org/artist/%'"
        } else {
            ""
        };
        let bookmark_isrc_rec = if include_bookmarks {
            "UNION
             SELECT DISTINCT b.uri AS w_uri, pt.label,
                    NULL AS w_mbid, im.isrc AS w_isrc, im.recording_mbid AS im_rec,
                    '[]' AS w_artists, im.artist_names_json AS im_artists
             FROM pinakes_uri_tags pt
             JOIN pinakes_isrc_mb im ON im.recording_mbid = substr(pt.uri, 35)
             JOIN bookmarks b ON b.uri = ('https://musicbrainz.org/isrc/' || im.isrc) AND b.deleted = 0
             WHERE pt.label IN ({ph}) AND pt.uri LIKE 'https://musicbrainz.org/recording/%'"
        } else {
            ""
        };
        let bookmark_isrc_artist = if include_bookmarks {
            "UNION
             SELECT DISTINCT b.uri AS w_uri, pt.label,
                    NULL AS w_mbid, im.isrc AS w_isrc, im.recording_mbid AS im_rec,
                    '[]' AS w_artists, im.artist_names_json AS im_artists
             FROM pinakes_uri_tags pt
             JOIN pinakes_isrc_artists ia ON ia.artist_mbid = substr(pt.uri, 32)
             JOIN pinakes_isrc_mb im ON im.isrc = ia.isrc
             JOIN bookmarks b ON b.uri = ('https://musicbrainz.org/isrc/' || im.isrc) AND b.deleted = 0
             WHERE pt.label IN ({ph}) AND pt.uri LIKE 'https://musicbrainz.org/artist/%'"
        } else {
            ""
        };

        let mut raw_hits: HashMap<String, Candidate> = HashMap::new();
        for chunk in wanted.chunks(500) {
            let ph = (1..=chunk.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(",");
            let b_direct_sql = bookmark_direct.replace("{ph}", &ph);
            let b_rec_sql = bookmark_isrc_rec.replace("{ph}", &ph);
            let b_art_sql = bookmark_isrc_artist.replace("{ph}", &ph);
            // Pure indexed UNION branches driven from `pinakes_uri_tags(label, uri)`:
            // no OR-in-JOIN cartesian products, no json_each, no correlated tracks scans.
            let mut stmt = conn.prepare(&format!(
                "SELECT DISTINCT pt.uri AS w_uri, pt.label,
                        w.mbid AS w_mbid, COALESCE(w.isrc, '') AS w_isrc, im.recording_mbid AS im_rec,
                        COALESCE(w.artist_names_json, '[]') AS w_artists, COALESCE(im.artist_names_json, '[]') AS im_artists
                 FROM pinakes_uri_tags pt
                 JOIN pinakes_wanted_uris w ON w.uri = pt.uri AND w.who = '' AND w.kind = 'track'
                 LEFT JOIN pinakes_isrc_mb im ON im.isrc = w.isrc
                 WHERE pt.label IN ({ph})
                   AND (pt.uri LIKE 'https://%' OR pt.uri LIKE 'http://%')
                 UNION
                 SELECT DISTINCT pt.uri AS w_uri, pt.label,
                        w.mbid AS w_mbid, COALESCE(w.isrc, '') AS w_isrc, im.recording_mbid AS im_rec,
                        COALESCE(w.artist_names_json, '[]') AS w_artists, COALESCE(im.artist_names_json, '[]') AS im_artists
                 FROM pinakes_uri_tags pt
                 JOIN tags t ON t.uri = pt.uri AND t.deleted = 0
                 LEFT JOIN pinakes_wanted_uris w ON w.uri = t.uri AND w.who = '' AND w.kind = 'track'
                 LEFT JOIN pinakes_isrc_mb im ON im.isrc = w.isrc
                 WHERE pt.label IN ({ph})
                   AND (pt.uri LIKE 'https://%' OR pt.uri LIKE 'http://%')
                   AND pt.uri NOT LIKE 'https://musicbrainz.org/release-group/%'
                   AND pt.uri NOT LIKE 'https://musicbrainz.org/artist/%'
                 {b_direct_sql}
                 UNION
                 SELECT DISTINCT w.uri AS w_uri, pt.label,
                        w.mbid AS w_mbid, im.isrc AS w_isrc, im.recording_mbid AS im_rec,
                        w.artist_names_json AS w_artists, im.artist_names_json AS im_artists
                 FROM pinakes_uri_tags pt
                 JOIN pinakes_isrc_mb im ON im.recording_mbid = substr(pt.uri, 35)
                 JOIN pinakes_wanted_uris w ON w.isrc = im.isrc AND w.who = '' AND w.kind = 'track'
                 WHERE pt.label IN ({ph})
                   AND pt.uri LIKE 'https://musicbrainz.org/recording/%'
                   AND (w.uri LIKE 'https://%' OR w.uri LIKE 'http://%')
                 UNION
                 SELECT DISTINCT w.uri AS w_uri, pt.label,
                        w.mbid AS w_mbid, COALESCE(w.isrc, '') AS w_isrc, im.recording_mbid AS im_rec,
                        w.artist_names_json AS w_artists, COALESCE(im.artist_names_json, '[]') AS im_artists
                 FROM pinakes_uri_tags pt
                 JOIN pinakes_wanted_uris w ON w.mbid = substr(pt.uri, 35) AND w.who = '' AND w.kind = 'track'
                 LEFT JOIN pinakes_isrc_mb im ON im.isrc = w.isrc
                 WHERE pt.label IN ({ph})
                   AND pt.uri LIKE 'https://musicbrainz.org/recording/%'
                   AND (w.uri LIKE 'https://%' OR w.uri LIKE 'http://%')
                 UNION
                 SELECT DISTINCT w.uri AS w_uri, pt.label,
                        w.mbid AS w_mbid, im.isrc AS w_isrc, im.recording_mbid AS im_rec,
                        w.artist_names_json AS w_artists, im.artist_names_json AS im_artists
                 FROM pinakes_uri_tags pt
                 JOIN pinakes_isrc_artists ia ON ia.artist_mbid = substr(pt.uri, 32)
                 JOIN pinakes_isrc_mb im ON im.isrc = ia.isrc
                 JOIN pinakes_wanted_uris w ON w.isrc = im.isrc AND w.who = '' AND w.kind = 'track'
                 WHERE pt.label IN ({ph})
                   AND pt.uri LIKE 'https://musicbrainz.org/artist/%'
                   AND (w.uri LIKE 'https://%' OR w.uri LIKE 'http://%')
                 UNION
                 SELECT DISTINCT t.uri AS w_uri, pt.label,
                        NULL AS w_mbid, im.isrc AS w_isrc, im.recording_mbid AS im_rec,
                        '[]' AS w_artists, im.artist_names_json AS im_artists
                 FROM pinakes_uri_tags pt
                 JOIN pinakes_isrc_mb im ON im.recording_mbid = substr(pt.uri, 35)
                 JOIN tags t ON t.uri = ('https://musicbrainz.org/isrc/' || im.isrc) AND t.deleted = 0
                 WHERE pt.label IN ({ph}) AND pt.uri LIKE 'https://musicbrainz.org/recording/%'
                 UNION
                 SELECT DISTINCT t.uri AS w_uri, pt.label,
                        NULL AS w_mbid, im.isrc AS w_isrc, im.recording_mbid AS im_rec,
                        '[]' AS w_artists, im.artist_names_json AS im_artists
                 FROM pinakes_uri_tags pt
                 JOIN pinakes_isrc_artists ia ON ia.artist_mbid = substr(pt.uri, 32)
                 JOIN pinakes_isrc_mb im ON im.isrc = ia.isrc
                 JOIN tags t ON t.uri = ('https://musicbrainz.org/isrc/' || im.isrc) AND t.deleted = 0
                 WHERE pt.label IN ({ph}) AND pt.uri LIKE 'https://musicbrainz.org/artist/%'
                 {b_rec_sql}
                 {b_art_sql}"
            ))?;
            for row in stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            })? {
                let (uri, label, w_mbid, w_isrc, im_rec, w_artists_j, im_artists_j) = row?;
                let Some(canon_uri) = parse_pinakes_uri(&uri) else {
                    continue;
                };
                if is_musicbrainz_or_isrc_uri(&canon_uri)
                    && matches!(
                        MusicUri::parse(&canon_uri),
                        Ok(MusicUri::ReleaseGroup { .. })
                            | Ok(MusicUri::Release { .. })
                            | Ok(MusicUri::Artist { .. })
                    )
                {
                    continue;
                }
                let entry = raw_hits.entry(canon_uri.clone()).or_default();
                if !entry.labels.contains(&label) {
                    entry.labels.push(label);
                }
                if entry.mbid.is_none() {
                    entry.mbid = im_rec.or(w_mbid).or_else(|| match MusicUri::parse(&canon_uri) {
                        Ok(MusicUri::Recording { mbid }) => Some(mbid.to_string()),
                        _ => None,
                    });
                }
                if !w_isrc.is_empty() {
                    push_isrc(&mut entry.isrcs, &w_isrc);
                } else if let Ok(MusicUri::Isrc { isrc }) = MusicUri::parse(&canon_uri) {
                    push_isrc(&mut entry.isrcs, isrc.as_str());
                }
                for j in [&w_artists_j, &im_artists_j] {
                    if j != "[]" {
                        if let Ok(names) = serde_json::from_str::<Vec<String>>(j) {
                            for n in names {
                                if !n.trim().is_empty() && !entry.artist_names.contains(&n) {
                                    entry.artist_names.push(n);
                                }
                            }
                        }
                    }
                }
            }
        }

        if raw_hits.is_empty() {
            return Ok(Vec::new());
        }

        // Enrich track candidates with Pinakes-discovered `mbid` / `isrcs_json` from
        // `pinakes_tag_cache` so service URLs recorded without a local ISRC still dedup against
        // library tracks and other URIs.
        let hit_uris: Vec<String> = raw_hits.keys().cloned().collect();
        for chunk in hit_uris.chunks(500) {
            let ph = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut cq = conn.prepare(&format!(
                "SELECT uri, mbid, isrcs_json FROM pinakes_tag_cache WHERE kind = 'track' AND uri IN ({ph})"
            ))?;
            for r in cq.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })? {
                let (u, c_mbid, c_isrcs_j) = r?;
                if let Some(entry) = raw_hits.get_mut(&u) {
                    if entry.mbid.is_none() {
                        entry.mbid = c_mbid;
                    }
                    if c_isrcs_j != "[]" {
                        if let Ok(list) = serde_json::from_str::<Vec<String>>(&c_isrcs_j) {
                            for i in list {
                                push_isrc(&mut entry.isrcs, &i);
                            }
                        }
                    }
                }
            }
        }

        // Batch-check resolved recording MBIDs and ISRCs against local library `tracks` using indexes
        let rec_list: Vec<String> = raw_hits
            .values()
            .filter_map(|c| c.mbid.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let lib_recs: HashSet<String> = tracks_of_recordings(&conn, &rec_list)?
            .into_iter()
            .map(|(_, mbid)| mbid)
            .collect();
        let mut lib_isrcs: HashSet<String> = HashSet::new();
        let isrc_list: Vec<String> = raw_hits
            .values()
            .flat_map(|c| c.isrcs.iter().cloned())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        for chunk in isrc_list.chunks(500) {
            let ph = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut q = conn.prepare(&format!(
                "SELECT DISTINCT UPPER(TRIM(isrc)) FROM tracks WHERE isrc IS NOT NULL AND UPPER(TRIM(isrc)) IN ({ph})"
            ))?;
            for r in q.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                row.get::<_, String>(0)
            })? {
                lib_isrcs.insert(r?);
            }
        }

        // Deduplicate across service/MB/ISRC URIs that represent the same song, filtering artist names.
        let mut ordered_raw: Vec<(String, Candidate)> = raw_hits.into_iter().collect();
        ordered_raw.sort_by(|a, b| {
            is_musicbrainz_or_isrc_uri(&a.0)
                .cmp(&is_musicbrainz_or_isrc_uri(&b.0))
                .then_with(|| a.0.cmp(&b.0))
        });

        let mut deduped: Vec<WantedTagMatch> = Vec::new();
        let mut seen_rec_idx: HashMap<String, usize> = HashMap::new();
        let mut seen_isrc_idx: HashMap<String, usize> = HashMap::new();
        for (uri, c) in ordered_raw {
            if c.mbid.as_ref().is_some_and(|m| lib_recs.contains(m))
                || c.isrcs.iter().any(|i| lib_isrcs.contains(i))
            {
                continue;
            }
            let artist_refs: Vec<&str> = c.artist_names.iter().map(String::as_str).collect();
            let filtered_labels: Vec<String> = c
                .labels
                .into_iter()
                .filter(|l| !is_artist_name_label(l, &artist_refs))
                .collect();
            if filtered_labels.is_empty() {
                continue;
            }
            let existing_idx = c
                .mbid
                .as_ref()
                .and_then(|m| seen_rec_idx.get(m).copied())
                .or_else(|| c.isrcs.iter().find_map(|i| seen_isrc_idx.get(i).copied()));
            if let Some(idx) = existing_idx {
                let target = &mut deduped[idx];
                target.uris.push(uri);
                for l in filtered_labels {
                    if !target.labels.contains(&l) {
                        target.labels.push(l);
                    }
                }
                if target.recording_mbid.is_none() {
                    target.recording_mbid = c.mbid.clone();
                }
                if target.isrc.is_none() {
                    target.isrc = c.isrcs.first().cloned();
                }
                for i in &c.isrcs {
                    seen_isrc_idx.entry(i.clone()).or_insert(idx);
                }
            } else {
                let idx = deduped.len();
                if let Some(m) = &c.mbid {
                    seen_rec_idx.insert(m.clone(), idx);
                }
                for i in &c.isrcs {
                    seen_isrc_idx.insert(i.clone(), idx);
                }
                deduped.push(WantedTagMatch {
                    uris: vec![uri.clone()],
                    uri,
                    labels: filtered_labels,
                    recording_mbid: c.mbid,
                    isrc: c.isrcs.into_iter().next(),
                });
            }
        }

        let mut out: Vec<WantedTagMatch> = deduped
            .into_iter()
            .filter(|m| !match_all || wanted.iter().all(|w| m.labels.contains(w)))
            .collect();
        out.sort_by(|a, b| a.uri.cmp(&b.uri));
        Ok(out)
    }

    /// Progress summary for suggested tags filling (`GET /v1/tags/suggested/status`) using indexed
    /// SQL/Rust batch lookups (O(1) extra scans at 20,000+ tracks) and owner-only service counters.
    pub fn suggested_tags_status(
        &self,
        catalogue_on: bool,
        include_service: bool,
    ) -> Result<SuggestedStatus> {
        let now = now_unix();
        let conn = self.lock();

        let lib_songs: u64 =
            conn.query_row("SELECT COUNT(*) FROM tracks", [], |r| r.get::<_, i64>(0))? as u64;
        let mut cached_ok_uris: HashSet<String> = HashSet::new();

        let waiting_artists: u64 = if catalogue_on {
            conn.query_row(
                "SELECT COUNT(*) FROM (
                    SELECT mbid FROM artists WHERE mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'artist' AND mbid IS NOT NULL
                 ) src LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/artist/' || src.mbid)
                 WHERE c.uri IS NULL OR c.next_retry_at <= ?1",
                params![now],
                |r| r.get::<_, i64>(0),
            )? as u64
        } else {
            conn.query_row(
                "SELECT COUNT(*) FROM (
                    SELECT mbid FROM artists WHERE mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'artist' AND mbid IS NOT NULL
                 ) src LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/artist/' || src.mbid)
                 WHERE c.uri IS NULL OR c.status = 'lookup_empty' OR c.next_retry_at <= ?1",
                params![now],
                |r| r.get::<_, i64>(0),
            )? as u64
        };
        let waiting_albums: u64 = if catalogue_on {
            conn.query_row(
                "SELECT COUNT(*) FROM (
                    SELECT release_group_mbid AS mbid FROM albums WHERE release_group_mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'album' AND mbid IS NOT NULL
                 ) src LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/release-group/' || src.mbid)
                 WHERE c.uri IS NULL OR c.next_retry_at <= ?1",
                params![now],
                |r| r.get::<_, i64>(0),
            )? as u64
        } else {
            conn.query_row(
                "SELECT COUNT(*) FROM (
                    SELECT release_group_mbid AS mbid FROM albums WHERE release_group_mbid IS NOT NULL
                    UNION
                    SELECT mbid FROM mb_matches WHERE kind = 'album' AND mbid IS NOT NULL
                 ) src LEFT JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/release-group/' || src.mbid)
                 WHERE c.uri IS NULL OR c.status = 'lookup_empty' OR c.next_retry_at <= ?1",
                params![now],
                |r| r.get::<_, i64>(0),
            )? as u64
        };

        let (service_ok, service_total, waiting_wanted) = if include_service {
            let wanted_mb_filter = if catalogue_on {
                "AND (c.uri IS NULL OR (c.status = 'lookup_empty' AND NOT (w.uri LIKE 'https://musicbrainz.org/%' OR w.uri LIKE 'https://beta.musicbrainz.org/%' OR w.uri LIKE 'http://musicbrainz.org/%' OR w.uri LIKE 'http://beta.musicbrainz.org/%')) OR c.next_retry_at <= ?1)"
            } else {
                "AND (c.uri IS NULL OR c.status = 'lookup_empty' OR c.next_retry_at <= ?1)"
            };
            let waiting_w: u64 = conn.query_row(
                &format!(
                    "SELECT COUNT(*) FROM pinakes_wanted_uris w
                     LEFT JOIN pinakes_tag_cache c ON c.uri = w.uri
                     WHERE w.who = ''
                       AND (w.uri LIKE 'https://%' OR w.uri LIKE 'http://%')
                       {wanted_mb_filter}"
                ),
                params![now],
                |r| r.get::<_, i64>(0),
            )? as u64;

            let mut w_stmt = conn.prepare(
                "SELECT w.uri, w.mbid, UPPER(TRIM(w.isrc)), im.recording_mbid,
                        (c.uri IS NOT NULL), (rc.uri IS NOT NULL), c.mbid, COALESCE(c.isrcs_json, '[]')
                 FROM pinakes_wanted_uris w
                 LEFT JOIN pinakes_tag_cache c ON c.uri = w.uri AND c.status = 'ok'
                 LEFT JOIN pinakes_isrc_mb im ON w.isrc IS NOT NULL AND im.isrc = UPPER(TRIM(w.isrc))
                 LEFT JOIN pinakes_tag_cache rc ON im.recording_mbid IS NOT NULL
                   AND rc.uri = ('https://musicbrainz.org/recording/' || im.recording_mbid) AND rc.status = 'ok'
                 WHERE w.who = '' AND w.kind = 'track'
                   AND (w.uri LIKE 'https://%' OR w.uri LIKE 'http://%')",
            )?;
            let mut rows = Vec::new();
            let mut recs_to_check = Vec::new();
            let mut isrcs_to_check = Vec::new();
            for r in w_stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, bool>(4)?,
                    r.get::<_, bool>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, String>(7)?,
                ))
            })? {
                let (uri, w_mbid, w_isrc, im_rec, c_ok, rc_ok, c_mbid, c_isrcs_j) = r?;
                let eff_rec = im_rec
                    .or(w_mbid)
                    .or(c_mbid)
                    .or_else(|| match MusicUri::parse(&uri) {
                        Ok(MusicUri::Recording { mbid }) => Some(mbid.to_string()),
                        _ => None,
                    });
                let mut eff_isrcs = Vec::new();
                if let Some(i) = w_isrc.filter(|s| !s.is_empty()) {
                    eff_isrcs.push(i);
                } else if let Ok(MusicUri::Isrc { isrc }) = MusicUri::parse(&uri) {
                    eff_isrcs.push(isrc.as_str().to_string());
                }
                if c_isrcs_j != "[]" {
                    if let Ok(list) = serde_json::from_str::<Vec<String>>(&c_isrcs_j) {
                        for i in list {
                            let up = i.trim().to_ascii_uppercase();
                            if !up.is_empty() && !eff_isrcs.contains(&up) {
                                eff_isrcs.push(up);
                            }
                        }
                    }
                }
                if let Some(m) = &eff_rec {
                    recs_to_check.push(m.clone());
                }
                for i in &eff_isrcs {
                    isrcs_to_check.push(i.clone());
                }
                rows.push((uri, eff_rec, eff_isrcs, c_ok || rc_ok));
            }
            recs_to_check.sort();
            recs_to_check.dedup();
            let lib_recs: HashSet<String> = tracks_of_recordings(&conn, &recs_to_check)?
                .into_iter()
                .map(|(_, mbid)| mbid)
                .collect();
            let mut lib_isrcs: HashSet<String> = HashSet::new();
            isrcs_to_check.sort();
            isrcs_to_check.dedup();
            for chunk in isrcs_to_check.chunks(500) {
                let ph = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let mut q = conn.prepare(&format!(
                    "SELECT DISTINCT UPPER(TRIM(isrc)) FROM tracks WHERE isrc IS NOT NULL AND UPPER(TRIM(isrc)) IN ({ph})"
                ))?;
                for r in q.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                    row.get::<_, String>(0)
                })? {
                    lib_isrcs.insert(r?);
                }
            }
            // Deduplicate service tracks sharing the same recording MBID or ISRC
            let mut svc_map: HashMap<String, bool> = HashMap::new();
            for (uri, rec, isrcs, ok) in rows {
                if rec.as_ref().is_some_and(|m| lib_recs.contains(m))
                    || isrcs.iter().any(|i| lib_isrcs.contains(i))
                {
                    continue;
                }
                let key = if let Some(m) = rec {
                    format!("mb:{m}")
                } else if let Some(i) = isrcs.first() {
                    format!("isrc:{i}")
                } else {
                    format!("uri:{uri}")
                };
                let entry = svc_map.entry(key).or_insert(false);
                *entry |= ok;
            }
            let total = svc_map.len() as u64;
            let ok = svc_map.into_values().filter(|v| *v).count() as u64;
            // Scope owner's `cached_ok` to owner-wanted, tagged, and bookmarked URIs (plus their
            // resolved ISRC recording/artist URIs), excluding other listeners' wanted service URIs.
            let mut owner_ok_stmt = conn.prepare(
                "SELECT c.uri FROM pinakes_tag_cache c
                 WHERE c.status = 'ok' AND (
                   c.uri IN (SELECT uri FROM pinakes_wanted_uris WHERE who = '')
                   OR c.uri IN (
                     SELECT 'https://musicbrainz.org/recording/' || m.recording_mbid
                     FROM pinakes_isrc_mb m
                     WHERE m.recording_mbid IS NOT NULL
                       AND (
                         m.isrc IN (SELECT UPPER(TRIM(isrc)) FROM pinakes_wanted_uris WHERE who = '' AND isrc IS NOT NULL)
                         OR m.isrc IN (SELECT UPPER(REPLACE(uri, 'https://musicbrainz.org/isrc/', '')) FROM pinakes_wanted_uris WHERE who = '' AND uri LIKE 'https://musicbrainz.org/isrc/%')
                         OR m.isrc IN (SELECT UPPER(REPLACE(uri, 'https://musicbrainz.org/isrc/', '')) FROM bookmarks WHERE deleted = 0 AND uri LIKE 'https://musicbrainz.org/isrc/%')
                         OR m.isrc IN (SELECT UPPER(REPLACE(uri, 'https://musicbrainz.org/isrc/', '')) FROM tags WHERE deleted = 0 AND uri LIKE 'https://musicbrainz.org/isrc/%')
                       )
                   )
                   OR c.uri IN (
                     SELECT 'https://musicbrainz.org/artist/' || ia.artist_mbid
                     FROM pinakes_isrc_artists ia
                     WHERE ia.isrc IN (SELECT UPPER(TRIM(isrc)) FROM pinakes_wanted_uris WHERE who = '' AND isrc IS NOT NULL)
                        OR ia.isrc IN (SELECT UPPER(REPLACE(uri, 'https://musicbrainz.org/isrc/', '')) FROM pinakes_wanted_uris WHERE who = '' AND uri LIKE 'https://musicbrainz.org/isrc/%')
                        OR ia.isrc IN (SELECT UPPER(REPLACE(uri, 'https://musicbrainz.org/isrc/', '')) FROM bookmarks WHERE deleted = 0 AND uri LIKE 'https://musicbrainz.org/isrc/%')
                        OR ia.isrc IN (SELECT UPPER(REPLACE(uri, 'https://musicbrainz.org/isrc/', '')) FROM tags WHERE deleted = 0 AND uri LIKE 'https://musicbrainz.org/isrc/%')
                   )
                 )",
            )?;
            for r in owner_ok_stmt.query_map([], |row| row.get::<_, String>(0))? {
                cached_ok_uris.insert(r?);
            }
            let mut tb_stmt = conn.prepare(
                "SELECT uri FROM tags WHERE deleted = 0 AND (uri LIKE 'https://%' OR uri LIKE 'http://%')
                 UNION
                 SELECT uri FROM bookmarks WHERE deleted = 0 AND (uri LIKE 'https://%' OR uri LIKE 'http://%')",
            )?;
            let tb_canons: Vec<String> = tb_stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .filter_map(|r| r.ok().and_then(|u| parse_pinakes_uri(&u)))
                .collect();
            for chunk in tb_canons.chunks(500) {
                let ph = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let mut q = conn.prepare(&format!(
                    "SELECT uri FROM pinakes_tag_cache WHERE status = 'ok' AND uri IN ({ph})"
                ))?;
                for r in q.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                    row.get::<_, String>(0)
                })? {
                    cached_ok_uris.insert(r?);
                }
            }
            (ok, total, waiting_w)
        } else {
            (0, 0, 0)
        };

        let unseen_bulk_tracks: u64 = conn.query_row(
            &format!(
                "SELECT (SELECT COUNT(*) FROM tracks t
                         WHERE t.recording_mbid IS NOT NULL
                           AND NOT EXISTS(SELECT 1 FROM pinakes_tag_cache c WHERE c.uri = ('https://musicbrainz.org/recording/' || t.recording_mbid)))
                      + (SELECT COUNT(*) FROM tracks t
                         WHERE {}
                           AND NOT EXISTS(SELECT 1 FROM pinakes_tag_cache c WHERE c.uri = t.canonical_uri))",
                identified_recording()
            ),
            [],
            |r| r.get::<_, i64>(0),
        )? as u64;

        // Collect all MBID-matched album/artist keys from `mb_matches`
        let mut mb_album_ok: HashSet<String> = HashSet::new();
        {
            let mut stmt = conn.prepare(
                "SELECT m.key, c.uri FROM mb_matches m
                 JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/release-group/' || m.mbid)
                 WHERE m.kind = 'album' AND m.mbid IS NOT NULL AND c.status = 'ok'",
            )?;
            for r in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
                let (k, u) = r?;
                mb_album_ok.insert(k);
                cached_ok_uris.insert(u);
            }
        }
        let mut mb_artist_ok: HashSet<String> = HashSet::new();
        {
            let mut stmt = conn.prepare(
                "SELECT m.key, c.uri FROM mb_matches m
                 JOIN pinakes_tag_cache c ON c.uri = ('https://musicbrainz.org/artist/' || m.mbid)
                 WHERE m.kind = 'artist' AND m.mbid IS NOT NULL AND c.status = 'ok'",
            )?;
            for r in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
                let (k, u) = r?;
                mb_artist_ok.insert(k);
                cached_ok_uris.insert(u);
            }
        }

        // Index-driven union of local library tracks covered via ok cache entries
        let mut ok_recs: Vec<String> = Vec::new();
        let mut ok_isrcs: Vec<String> = Vec::new();
        let mut ok_rgs: Vec<String> = Vec::new();
        let mut ok_artists: Vec<String> = Vec::new();
        {
            let mut cstmt = conn.prepare(
                "SELECT uri FROM pinakes_tag_cache
                 WHERE status = 'ok' AND uri LIKE 'https://musicbrainz.org/%'",
            )?;
            for r in cstmt.query_map([], |row| row.get::<_, String>(0))? {
                let uri = r?;
                if let Some(id) = uri.strip_prefix("https://musicbrainz.org/recording/") {
                    ok_recs.push(id.to_string());
                } else if let Some(code) = uri.strip_prefix("https://musicbrainz.org/isrc/") {
                    ok_isrcs.push(code.to_ascii_uppercase());
                } else if let Some(id) = uri.strip_prefix("https://musicbrainz.org/release-group/") {
                    ok_rgs.push(id.to_string());
                } else if let Some(id) = uri.strip_prefix("https://musicbrainz.org/artist/") {
                    ok_artists.push(id.to_string());
                }
            }
        }
        let mut covered: HashSet<i64> = HashSet::new();
        for (tid, mbid) in tracks_of_recordings(&conn, &ok_recs)? {
            covered.insert(tid);
            cached_ok_uris.insert(recording_uri(&mbid));
        }
        for chunk in ok_isrcs.chunks(500) {
            let ph = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut q = conn.prepare(&format!(
                "SELECT id, UPPER(TRIM(isrc)) FROM tracks WHERE isrc IS NOT NULL AND UPPER(TRIM(isrc)) IN ({ph})"
            ))?;
            for r in q.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })? {
                let (tid, isrc) = r?;
                covered.insert(tid);
                if let Some(u) = isrc_uri(&isrc) {
                    cached_ok_uris.insert(u);
                }
            }
        }
        for chunk in ok_rgs.chunks(500) {
            let ph = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut q = conn.prepare(&format!(
                "SELECT t.id, al.release_group_mbid FROM tracks t
                 JOIN albums al ON al.id = t.album_id
                 WHERE al.release_group_mbid IN ({ph})"
            ))?;
            for r in q.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })? {
                let (tid, rg) = r?;
                covered.insert(tid);
                cached_ok_uris.insert(release_group_uri(&rg));
            }
        }
        for chunk in ok_artists.chunks(500) {
            let ph = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut q = conn.prepare(&format!(
                "SELECT ta.track_id, a.mbid FROM track_artists ta
                 JOIN artists a ON a.id = ta.artist_id
                 WHERE a.mbid IN ({ph})"
            ))?;
            for r in q.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })? {
                let (tid, ambid) = r?;
                covered.insert(tid);
                cached_ok_uris.insert(artist_uri(&ambid));
            }
        }
        if !mb_album_ok.is_empty() {
            let mut al_stmt = conn.prepare(
                "SELECT al.id, al.title,
                        COALESCE(al.album_artist, (SELECT a.name FROM tracks t
                            JOIN track_artists ta ON ta.track_id = t.id JOIN artists a ON a.id = ta.artist_id
                            WHERE t.album_id = al.id ORDER BY t.disc_no, t.track_no, ta.position LIMIT 1), ''),
                        (SELECT COUNT(*) FROM tracks t WHERE t.album_id = al.id)
                 FROM albums al WHERE al.release_group_mbid IS NULL",
            )?;
            let mut matched_aids = Vec::new();
            for r in al_stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, u32>(3)?,
                ))
            })? {
                let (aid, title, artist, count) = r?;
                if mb_album_ok.contains(&crate::matching::album_key(&title, &artist, count.into())) {
                    matched_aids.push(aid);
                }
            }
            for aid in matched_aids {
                let mut tq = conn.prepare_cached("SELECT id FROM tracks WHERE album_id = ?1")?;
                for r in tq.query_map(params![aid], |r| r.get::<_, i64>(0))? {
                    covered.insert(r?);
                }
            }
        }
        if !mb_artist_ok.is_empty() {
            let mut ar_stmt = conn.prepare("SELECT id, name FROM artists WHERE mbid IS NULL")?;
            let mut matched_ar = Vec::new();
            for r in ar_stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
                let (aid, name) = r?;
                if mb_artist_ok.contains(&plain_name(&name)) {
                    matched_ar.push(aid);
                }
            }
            for aid in matched_ar {
                let mut tq =
                    conn.prepare_cached("SELECT track_id FROM track_artists WHERE artist_id = ?1")?;
                for r in tq.query_map(params![aid], |r| r.get::<_, i64>(0))? {
                    covered.insert(r?);
                }
            }
        }

        let with_library = covered.len() as u64;
        let total_songs = lib_songs + service_total;
        let with_tags = with_library + service_ok;
        let still_waiting_lib = if unseen_bulk_tracks > 0 || waiting_albums > 0 || waiting_artists > 0 {
            lib_songs.saturating_sub(with_library.min(lib_songs))
        } else {
            0
        };
        let waiting = still_waiting_lib.max(unseen_bulk_tracks) + service_total.saturating_sub(service_ok);

        let cached_ok = cached_ok_uris.len() as u64;

        Ok(SuggestedStatus {
            total_songs,
            with_tags,
            waiting,
            cached_ok,
            waiting_artists,
            waiting_albums,
            waiting_wanted,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pm_model::{Album, Artist, AudioFile, AudioFormat, Isrc, Mbid, Track};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    /// The processor time this thread has used (Linux), without the time it waited for a busy machine.
    fn cpu_time() -> Option<Duration> {
        let s = std::fs::read_to_string("/proc/thread-self/schedstat").ok()?;
        Some(Duration::from_nanos(s.split_whitespace().next()?.parse().ok()?))
    }

    /// Runs `f` and checks how much work it was, not how long it took: a busy machine changes the
    /// clock, but not the number of SQLite's steps. A lost index, a worse plan or rows loaded for
    /// every song add steps; the processor time is for work outside SQLite that grows with the
    /// square of the library.
    fn work<T>(lib: &Library, what: &str, limit: u64, f: impl FnOnce() -> T) -> T {
        // Asked every 10 steps: a query that is shorter than that is not counted.
        const EVERY: u32 = 10;
        let steps = Arc::new(AtomicU64::new(0));
        let seen = steps.clone();
        let count = move || {
            seen.fetch_add(EVERY.into(), Ordering::Relaxed);
            false
        };
        lib.lock().progress_handler(EVERY as i32, Some(count)).unwrap();
        let before = cpu_time();
        let out = f();
        let cpu = before.and_then(|b| Some(cpu_time()? - b)).unwrap_or_default();
        lib.lock().progress_handler(0, None::<fn() -> bool>).unwrap();
        let steps = steps.load(Ordering::Relaxed);
        eprintln!("{what}: {steps} steps, limit {limit}, processor time {cpu:?}");
        assert!(steps <= limit, "{what}: {steps} SQLite steps, limit {limit}");
        assert!(
            cpu < Duration::from_millis(600),
            "{what} took {cpu:?} of processor time"
        );
        out
    }

    fn sample_track(i: usize) -> Track {
        Track {
            id: None,
            title: format!("Song {i}"),
            artists: vec![Artist {
                id: None,
                name: format!("Artist {}", i % 100),
                mbid: Some(Mbid::parse(&format!("10000000-0000-0000-0000-{:012}", i % 100)).unwrap()),
            }],
            album: Some(Album {
                id: None,
                title: format!("Album {}", i % 500),
                album_artist: None,
                release_mbid: None,
                release_group_mbid: Some(
                    Mbid::parse(&format!("20000000-0000-0000-0000-{:012}", i % 500)).unwrap(),
                ),
                year: Some(2020),
                upc: None,
                total_discs: None,
            }),
            track_no: Some(1),
            disc_no: Some(1),
            duration_ms: Some(200_000),
            file: AudioFile {
                path: format!("/music/{i}.flac").into(),
                size_bytes: 1000,
                mtime_unix: 100,
                container: "flac".into(),
                format: AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(200_000),
            },
            recording_mbid: Some(Mbid::parse(&format!("30000000-0000-0000-0000-{:012}", i + 1)).unwrap()),
            isrc: Isrc::parse(&format!("USXYZ20{:05}", i % 10_000)).ok(),
            acoustid: None,
            canonical: None,
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        }
    }

    #[test]
    fn suggested_tags_order_song_album_artist_and_dedupe_and_pending_keeps_ok() {
        let lib = Library::open_in_memory().unwrap();
        let tid = lib.upsert_track(&sample_track(1)).unwrap().0;
        let tracks = lib.list_tracks(None, 5).unwrap();
        let tr = &tracks[0];
        let rec_u = recording_uri(&tr.recording_mbid.unwrap().to_string());
        let rg_u = release_group_uri(&tr.album.as_ref().unwrap().release_group_mbid.unwrap().to_string());
        let ar_u = artist_uri(&tr.artists[0].mbid.unwrap().to_string());

        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: ar_u.clone(),
            kind: "artist".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec!["ambient".into(), "electronic".into(), "artist-1".into()],
            genres: vec!["ambient".into(), "idm".into()],
            credits: vec![SuggestedCredit {
                field: "genre".into(),
                provider: "musicbrainz".into(),
                source_url: None,
                author: Some("MusicBrainz contributors".into()),
                license: Some("CC-BY-NC-SA-3.0".into()),
                license_url: Some("https://creativecommons.org/licenses/by-nc-sa/3.0/".into()),
            }],
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 200,
        })
        .unwrap();
        // A later 202 Pending must NOT clobber existing ok labels
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: ar_u.clone(),
            kind: "artist".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec![],
            genres: vec![],
            credits: vec![],
            status: "pending".into(),
            fetched_at: 150,
            next_retry_at: 270,
        })
        .unwrap();
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: rg_u.clone(),
            kind: "album".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec!["deep-house".into(), "ambient".into()],
            genres: vec![],
            credits: vec![],
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 200,
        })
        .unwrap();
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: rec_u.clone(),
            kind: "track".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec!["club".into()],
            genres: vec!["electronic".into()],
            credits: vec![],
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 200,
        })
        .unwrap();

        let got = lib.suggested_tags_for_track(TrackId(tid)).unwrap();
        let pairs: Vec<(&str, &str)> = got.iter().map(|t| (t.from.as_str(), t.label.as_str())).collect();
        assert_eq!(
            pairs,
            vec![
                ("song", "club"),
                ("song", "electronic"),
                ("album", "deep-house"),
                ("album", "ambient"),
                ("artist", "idm"),
            ]
        );
    }

    #[test]
    fn bulk_lookup_and_resolve_skip_plain_library_recordings_and_search_scales_to_20k_songs() {
        let lib = Library::open_in_memory().unwrap();
        {
            let mut conn = lib.lock();
            let tx = conn.transaction().unwrap();
            for a in 0..100 {
                tx.execute(
                    "INSERT INTO artists(id, name, mbid) VALUES (?1, ?2, ?3)",
                    params![
                        a + 1,
                        format!("Artist {a}"),
                        format!("10000000-0000-0000-0000-{a:012}")
                    ],
                )
                .unwrap();
            }
            for al in 0..500 {
                tx.execute(
                    "INSERT INTO albums(id, title, release_group_mbid) VALUES (?1, ?2, ?3)",
                    params![
                        al + 1,
                        format!("Album {al}"),
                        format!("20000000-0000-0000-0000-{al:012}")
                    ],
                )
                .unwrap();
            }
            for i in 0..20_000 {
                tx.execute(
                    "INSERT INTO tracks(id, title, album_id, recording_mbid, isrc) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        i + 1,
                        format!("Song {i}"),
                        (i % 500) + 1,
                        format!("30000000-0000-0000-0000-{:012}", i + 1),
                        format!("USXYZ20{:05}", i % 10_000)
                    ],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO track_artists(track_id, artist_id, position) VALUES (?1, ?2, 0)",
                    params![i + 1, (i % 100) + 1],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        // next_resolve_candidates NEVER queues the 20,000 tracks — only artists/albums/wanted
        let resolve_queue = lib.next_resolve_candidates(100, 1000, false).unwrap();
        assert_eq!(resolve_queue.len(), 600);
        assert!(resolve_queue.iter().all(|(_, k)| k == "album" || k == "artist"));
        // With catalogue ON, resolve skips MusicBrainz entities completely
        assert!(lib.next_resolve_candidates(100, 1000, true).unwrap().is_empty());

        // Upsert tags on 1 artist (hits ~200 songs)
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: artist_uri("10000000-0000-0000-0000-000000000005"),
            kind: "artist".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec!["ambient".into()],
            genres: vec![],
            credits: vec![],
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 999,
        })
        .unwrap();

        let hits = work(&lib, "narrow search", 6_000, || {
            lib.search_tracks_by_suggested_tags(&["ambient".into()], false, 50)
                .unwrap()
        });
        assert_eq!(hits.len(), 50);
        let status = work(&lib, "status", 400_000, || {
            lib.suggested_tags_status(true, true).unwrap()
        });
        assert_eq!(status.with_tags, 200);

        // Broad label matching ALL 20,000 tracks (e.g. a top-level genre) must stay fast by only
        // loading artists for the first `limit` slice rather than all 20,000 rows.
        for a in 0..100 {
            lib.upsert_pinakes_card(&PinakesCardWrite {
                uri: artist_uri(&format!("10000000-0000-0000-0000-{a:012}")),
                kind: "artist".into(),
                mbid: None,
                isrcs: vec![],
                labels: vec!["electronic".into()],
                genres: vec![],
                credits: vec![],
                status: "ok".into(),
                fetched_at: 100,
                next_retry_at: 999,
            })
            .unwrap();
        }
        // Populate 2,000 wanted links + 2,000 ISRC rows + tagged wanted cards per FIX-1 Item G.
        {
            let mut conn = lib.lock();
            let tx = conn.transaction().unwrap();
            for w in 0..2_000usize {
                let w_uri = format!("https://tidal.com/track/{}", 100_000 + w);
                let rec = format!("40000000-0000-0000-0000-{w:012}");
                let isrc = format!("USWNT20{w:05}");
                let a_mbid = format!("10000000-0000-0000-0000-{:012}", w % 100);
                tx.execute(
                    "INSERT INTO pinakes_wanted_uris(uri, who, kind, reason, mbid, isrc, artist_names_json, wanted_at)
                     VALUES (?1, '', 'track', 'open', ?2, ?3, '[\"Wanted Artist\"]', ?4)",
                    params![w_uri, rec, isrc, (w + 1) as i64],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO pinakes_isrc_mb(isrc, recording_mbid, artist_mbids_json, artist_names_json, checked_at, next_retry_at)
                     VALUES (?1, ?2, ?3, '[\"Wanted Artist\"]', 100, 999)",
                    params![isrc, rec, format!("[\"{a_mbid}\"]")],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO pinakes_isrc_artists(isrc, artist_mbid) VALUES (?1, ?2)",
                    params![isrc, a_mbid],
                )
                .unwrap();
                if w < 500 {
                    tx.execute(
                        "INSERT INTO pinakes_tag_cache(uri, kind, mbid, isrcs_json, labels_json, genres_json, credits_json, status, fetched_at, next_retry_at)
                         VALUES (?1, 'track', ?2, ?3, '[\"dub\"]', '[]', '[]', 'ok', 100, 999)",
                        params![w_uri, rec, format!("[\"{isrc}\"]")],
                    )
                    .unwrap();
                    tx.execute(
                        "INSERT INTO pinakes_uri_tags(label, uri) VALUES ('dub', ?1)",
                        params![w_uri],
                    )
                    .unwrap();
                }
            }
            tx.commit().unwrap();
        }
        let (bulk_plan, bulk_has_more) = work(&lib, "bulk plan", 120_000, || {
            lib.plan_bulk_lookup(100, 32, true).unwrap()
        });
        assert!(!bulk_plan.is_empty());
        assert!(bulk_has_more);

        let (isrc_plan, isrc_has_more) = work(&lib, "ISRC plan", 150_000, || {
            lib.plan_wanted_isrcs(100, 32).unwrap()
        });
        assert!(isrc_plan.is_empty(), "all 2k wanted ISRCs are already mapped");
        assert!(!isrc_has_more);

        let resolve_plan = work(&lib, "resolve plan", 70_000, || {
            lib.next_resolve_candidates(100, 32, false).unwrap()
        });
        assert_eq!(resolve_plan.len(), 32);

        let broad_hits = work(&lib, "broad 20k search", 180_000, || {
            lib.search_tracks_by_suggested_tags(&["electronic".into()], false, 50)
                .unwrap()
        });
        assert_eq!(broad_hits.len(), 50);

        let wanted_hits = work(&lib, "2k wanted + 2k ISRC search", 110_000, || {
            lib.search_wanted_uris_by_suggested_tags(&["dub".into()], false, true, true)
                .unwrap()
        });
        assert_eq!(wanted_hits.len(), 500);

        let broad_status = work(&lib, "broad 20k + 2k status", 1_000_000, || {
            lib.suggested_tags_status(true, true).unwrap()
        });
        assert_eq!(broad_status.with_tags, 20_500);
    }

    #[test]
    fn lookup_empty_bumps_ok_retry_and_bookmarks_tags_isrcs_plan_cleanly() {
        let lib = Library::open_in_memory().unwrap();
        let wanted = recording_uri("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        lib.mark_wanted_uri(
            &wanted,
            "",
            "track",
            "open",
            Some("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
            None,
            &[],
            10,
        )
        .unwrap();
        // Seed stopgap genre-only 'ok' row -> invalidate -> lookup_empty must advance retry_at!
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: wanted.clone(),
            kind: "track".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec![],
            genres: vec!["dub".into()],
            credits: vec![],
            status: "ok".into(),
            fetched_at: 10,
            next_retry_at: 500,
        })
        .unwrap();
        lib.invalidate_catalogue_cache().unwrap();
        assert_eq!(lib.plan_bulk_lookup(100, 10, true).unwrap().0.len(), 1);
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: wanted.clone(),
            kind: "track".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec![],
            genres: vec![],
            credits: vec![],
            status: "lookup_empty".into(),
            fetched_at: 100,
            next_retry_at: 100,
        })
        .unwrap();
        assert!(
            lib.plan_bulk_lookup(101, 10, true).unwrap().0.is_empty(),
            "lookup_empty on missing catalogue item must not starve bulk lookup loop"
        );
        let preserved = lib
            .suggested_tags_for_sources(&[("song", wanted.clone())], &[])
            .unwrap();
        assert_eq!(preserved.len(), 1);
        assert_eq!(preserved[0].label, "dub");

        // Error writes must back off for ERROR_RETRY_SECS without overwriting 'ok' rows
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: wanted.clone(),
            kind: "track".into(),
            mbid: None,
            isrcs: vec![],
            labels: vec![],
            genres: vec![],
            credits: vec![],
            status: "error".into(),
            fetched_at: 200,
            next_retry_at: 200,
        })
        .unwrap();
        assert_eq!(
            lib.suggested_tags_for_sources(&[("song", wanted.clone())], &[])
                .unwrap()
                .len(),
            1
        );

        // Pre-existing ISRC bookmark and tag + non-allowlisted bookmark: only music URLs plan cleanly
        let bm_isrc_uri = isrc_uri("GBZZZ2200011").unwrap();
        let tag_isrc_uri = isrc_uri("FRZZZ2200022").unwrap();
        {
            let conn = lib.lock();
            conn.execute(
                "INSERT INTO bookmarks(uri, created_at, deleted) VALUES (?1, 10, 0)",
                params![bm_isrc_uri],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bookmarks(uri, created_at, deleted) VALUES ('https://evil.invalid/track/1', 10, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tags(id, uri, label, created_at, deleted) VALUES ('t1', ?1, 'fav', 10, 0)",
                params![tag_isrc_uri],
            )
            .unwrap();
        }
        assert!(lib
            .plan_bulk_lookup(300, 20, true)
            .unwrap()
            .0
            .into_iter()
            .all(|(u, _)| !u.contains("evil.invalid")));

        let (isrcs, _) = lib.plan_wanted_isrcs(300, 10).unwrap();
        assert!(isrcs.contains(&"GBZZZ2200011".to_string()), "{isrcs:?}");
        assert!(isrcs.contains(&"FRZZZ2200022".to_string()), "{isrcs:?}");

        assert!(lib
            .next_resolve_candidates(200, 10, true)
            .unwrap()
            .into_iter()
            .all(|(u, _)| !u.contains("/isrc/")));

        let bm_rec = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        lib.upsert_isrc_mb(
            &IsrcMbRow {
                isrc: "GBZZZ2200011".into(),
                recording_mbid: Some(bm_rec.into()),
                artist_mbids: vec![],
                artist_names: vec!["The Artist".into()],
            },
            200,
            200 + OK_REFRESH_SECS,
        )
        .unwrap();
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: recording_uri(bm_rec),
            kind: "track".into(),
            mbid: Some(bm_rec.into()),
            isrcs: vec![],
            labels: vec!["breaks".into(), "the-artist".into()],
            genres: vec![],
            credits: vec![],
            status: "ok".into(),
            fetched_at: 200,
            next_retry_at: 900,
        })
        .unwrap();
        // Owner can see bookmarked & tagged matches; non-owner sees neither; artist name label filtered
        assert!(lib
            .search_wanted_uris_by_suggested_tags(&["breaks".into()], true, false, false)
            .unwrap()
            .is_empty());
        assert!(lib
            .search_wanted_uris_by_suggested_tags(&["breaks".into()], true, true, false)
            .unwrap()
            .is_empty());
        let bm_hits = lib
            .search_wanted_uris_by_suggested_tags(&["breaks".into()], true, true, true)
            .unwrap();
        assert_eq!(bm_hits.len(), 1);
        assert_eq!(bm_hits[0].labels, vec!["breaks".to_string()]);
        assert!(lib
            .search_wanted_uris_by_suggested_tags(&["the-artist".into()], true, true, true)
            .unwrap()
            .is_empty());

        // Guest wanted service play does NOT count in owner status or owner search (`1` is the
        // owner's own `wanted` item inserted at the top of this test, NOT `2`).
        lib.mark_wanted_uri(
            "https://open.spotify.com/track/999",
            "guest-pubky",
            "track",
            "play",
            Some(bm_rec),
            Some("GBZZZ2200011"),
            &[],
            250,
        )
        .unwrap();
        assert_eq!(lib.suggested_tags_status(true, false).unwrap().waiting_wanted, 0);
        let owner_st = lib.suggested_tags_status(true, true).unwrap();
        assert_eq!(owner_st.total_songs, 1);
        assert!(lib
            .search_wanted_uris_by_suggested_tags(&["breaks".into()], true, true, false)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn canonicalizes_uncanonicalized_tags_bookmarks_and_dedups_via_cache_mbid_isrcs() {
        let lib = Library::open_in_memory().unwrap();
        let rec_mbid = "77771111-1111-4111-8111-111111111111";
        let mut t = sample_track(1);
        t.recording_mbid = Some(Mbid::parse(rec_mbid).unwrap());
        t.isrc = Some(Isrc::parse("GBXYZ2200001").unwrap());
        lib.upsert_track(&t).unwrap();
        // Bookmark & tag with uncanonicalized URLs
        lib.add_bookmark("b1", "https://tidal.com/browse/track/555?si=abc", 100)
            .unwrap();
        lib.add_tag("t1", "https://open.spotify.com/track/556?si=def", "dub", 100)
            .unwrap();
        // Upsert cache cards for their canonical forms (one with Pinakes-discovered MBID matching
        // the library track, one via ISRC)
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: "https://tidal.com/track/555".into(),
            kind: "track".into(),
            mbid: Some(rec_mbid.into()),
            isrcs: Vec::new(),
            labels: vec!["ambient".into()],
            genres: Vec::new(),
            credits: Vec::new(),
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 999,
        })
        .unwrap();
        lib.upsert_pinakes_card(&PinakesCardWrite {
            uri: "https://open.spotify.com/track/556".into(),
            kind: "track".into(),
            mbid: None,
            isrcs: vec!["GBXYZ2200001".into()],
            labels: vec!["ambient".into()],
            genres: Vec::new(),
            credits: Vec::new(),
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 999,
        })
        .unwrap();
        // Also mark wanted WITHOUT local mbid/isrc
        lib.mark_wanted_uri(
            "https://tidal.com/track/555",
            "",
            "track",
            "open",
            None,
            None,
            &[],
            100,
        )
        .unwrap();

        // Neither bulk planner nor resolve planner should re-queue the already-cached canonical URIs!
        assert!(
            !lib.plan_bulk_lookup(200, 10, true)
                .unwrap()
                .0
                .iter()
                .any(|(u, _)| u.contains("555") || u.contains("556")),
            "uncanonicalized bookmark/tag must match canonical cache"
        );
        assert!(!lib
            .next_resolve_candidates(200, 10, false)
            .unwrap()
            .iter()
            .any(|(u, _)| u.contains("555") || u.contains("556")));

        // Both wanted/bookmarked service URIs must dedup against the library track via `pinakes_tag_cache.mbid` and `isrcs_json`!
        assert!(lib
            .search_wanted_uris_by_suggested_tags(&["ambient".into()], true, true, true)
            .unwrap()
            .is_empty());
        let st = lib.suggested_tags_status(true, true).unwrap();
        assert_eq!(
            st.total_songs, 1,
            "service duplicate must not inflate status total: {st:?}"
        );
    }

    #[test]
    fn x2_due_ok_phase2_links_are_never_intercepted_by_phase1_lookup() {
        let dir = tempfile::tempdir().unwrap();
        let lib = Library::open(&dir.path().join("lib.db")).unwrap();
        let artist_mbid = "61111111-1111-1111-1111-111111111111";
        let album_mbid = "62222222-2222-2222-2222-222222222222";
        let artist_u = artist_uri(artist_mbid);
        let album_u = release_group_uri(album_mbid);
        let tagged_service_u = "https://tidal.com/track/929292";
        let bookmarked_artist_u = "https://musicbrainz.org/artist/63333333-3333-3333-3333-333333333333";

        {
            let conn = lib.lock();
            conn.execute(
                "INSERT INTO artists (id, name, mbid) VALUES (1, 'Artist', ?1)",
                params![artist_mbid],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO albums (id, title, release_group_mbid) VALUES (1, 'Album', ?1)",
                params![album_mbid],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tags (id, uri, label, created_at) VALUES (1, ?1, 'dub', 100)",
                params![tagged_service_u],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bookmarks (uri, created_at) VALUES (?1, 100)",
                params![bookmarked_artist_u],
            )
            .unwrap();
        }
        for u in [&artist_u, &album_u, tagged_service_u, bookmarked_artist_u] {
            lib.upsert_pinakes_card(&PinakesCardWrite {
                uri: u.to_string(),
                kind: "track".into(),
                mbid: None,
                isrcs: Vec::new(),
                labels: Vec::new(),
                genres: vec!["dub".into()],
                credits: Vec::new(),
                status: "ok".into(),
                fetched_at: 100,
                next_retry_at: 150,
            })
            .unwrap();
        }

        // Catalogue OFF: due `ok` artist, album, tagged service link, and bookmarked artist belong
        // to Phase 2 (`resolve`), never Phase 1 (`lookup`).
        let (bulk_off, _) = lib.plan_bulk_lookup(200, 20, false).unwrap();
        assert!(
            bulk_off.is_empty(),
            "catalogue=false must not intercept due ok Phase-2 links in Phase 1: {bulk_off:?}"
        );
        let res_off: Vec<String> = lib
            .next_resolve_candidates(200, 20, false)
            .unwrap()
            .into_iter()
            .map(|(u, _)| u)
            .collect();
        for u in [&artist_u, &album_u, tagged_service_u, bookmarked_artist_u] {
            assert!(
                res_off.iter().any(|x| x == u),
                "catalogue=false must offer {u} to Phase 2 resolve: {res_off:?}"
            );
        }

        // Catalogue ON: MB links go to Phase 1, while due `ok` non-MB tagged/bookmarked service link
        // still goes to Phase 2 (`resolve`) and is NOT intercepted by Phase 1 (`lookup`).
        let (bulk_on, _) = lib.plan_bulk_lookup(200, 20, true).unwrap();
        assert!(
            !bulk_on.iter().any(|(u, _)| u == tagged_service_u),
            "catalogue=true must not intercept due ok non-MB service link in Phase 1: {bulk_on:?}"
        );
        let res_on = lib.next_resolve_candidates(200, 20, true).unwrap();
        assert!(
            res_on.iter().any(|(u, _)| u == tagged_service_u),
            "catalogue=true must offer due ok non-MB service link to Phase 2 resolve: {res_on:?}"
        );
    }

    /// Songs without a MusicBrainz ID in their file, known by their identity only.
    mod identified {
        use super::*;
        use pm_model::Confidence;

        /// Recording `n` of the songs below.
        fn rec(n: usize) -> Mbid {
            Mbid::parse(&format!("50000000-0000-4000-8000-{n:012}")).unwrap()
        }

        /// Song `n` as identification leaves it: no MusicBrainz ID in its file, `canonical` found for it.
        fn identified(lib: &Library, n: usize, confidence: Confidence) -> i64 {
            let mut t = sample_track(n);
            t.recording_mbid = None;
            t.isrc = None;
            t.canonical = Some((MusicUri::Recording { mbid: rec(n) }, confidence));
            lib.upsert_track(&t).unwrap().0
        }

        /// Four songs: one identified, one only suggested, one below the threshold, and one whose tags
        /// name another recording than its identity. Their ids, in that order.
        fn four_songs(lib: &Library) -> [i64; 4] {
            let sure = identified(lib, 1, Confidence::AlbumFit { score: 0.87 });
            let suggested = identified(lib, 2, Confidence::Fuzzy { score: 0.95 });
            let unsure = identified(lib, 3, Confidence::Auto { score: 0.8 });
            let mut t = sample_track(4);
            t.recording_mbid = Some(rec(40));
            t.isrc = None;
            t.canonical = Some((MusicUri::Recording { mbid: rec(4) }, Confidence::ConfirmedByUser));
            [sure, suggested, unsure, lib.upsert_track(&t).unwrap().0]
        }

        fn tag(lib: &Library, uri: &str, label: &str) {
            lib.upsert_pinakes_card(&PinakesCardWrite {
                uri: uri.into(),
                kind: "track".into(),
                mbid: None,
                isrcs: vec![],
                labels: vec![label.into()],
                genres: vec![],
                credits: vec![],
                status: "ok".into(),
                fetched_at: 100,
                next_retry_at: 9_999_999_999,
            })
            .unwrap();
        }

        #[test]
        fn pinakes_is_asked_about_songs_only_identification_knows() {
            let lib = Library::open_in_memory().unwrap();
            four_songs(&lib);
            for catalogue_on in [true, false] {
                let mut asked: Vec<String> = lib
                    .plan_bulk_lookup(100, 50, catalogue_on)
                    .unwrap()
                    .0
                    .into_iter()
                    .filter_map(|(u, k)| (k == "track").then_some(u))
                    .collect();
                asked.sort();
                assert_eq!(
                    asked,
                    [
                        recording_uri(&rec(1).to_string()),
                        recording_uri(&rec(40).to_string())
                    ],
                    "neither a suggestion nor an unsure identity is asked about, and tags go first"
                );
            }
            // The page's "waiting" count has them too: nothing else waits here
            lib.lock()
                .execute_batch("UPDATE artists SET mbid = NULL; UPDATE albums SET release_group_mbid = NULL;")
                .unwrap();
            assert_eq!(lib.suggested_tags_status(true, true).unwrap().waiting, 4);
            tag(&lib, &recording_uri(&rec(40).to_string()), "dub");
            assert_eq!(lib.suggested_tags_status(true, true).unwrap().waiting, 3);
            tag(&lib, &recording_uri(&rec(1).to_string()), "dub");
            assert_eq!(lib.suggested_tags_status(true, true).unwrap().waiting, 0);
        }

        #[test]
        fn a_song_only_identification_knows_shows_its_own_tags() {
            let lib = Library::open_in_memory().unwrap();
            let songs = four_songs(&lib);
            for n in [1, 2, 3, 4, 40] {
                tag(&lib, &recording_uri(&rec(n).to_string()), &format!("own-{n}"));
            }
            let shown = songs.map(|id| {
                lib.suggested_tags_for_track(TrackId(id))
                    .unwrap()
                    .into_iter()
                    .map(|t| (t.from, t.label))
                    .collect::<Vec<_>>()
            });
            let own = |n: usize| vec![("song".to_string(), format!("own-{n}"))];
            assert_eq!(shown, [own(1), vec![], vec![], own(40)]);
        }

        #[test]
        fn a_tag_search_finds_songs_only_identification_knows_once() {
            let lib = Library::open_in_memory().unwrap();
            let songs = four_songs(&lib);
            for n in [1, 2, 3, 4, 40] {
                tag(&lib, &recording_uri(&rec(n).to_string()), "dub");
            }
            let found = |labels: &[String]| -> Vec<i64> {
                lib.search_tracks_by_suggested_tags(labels, true, 50)
                    .unwrap()
                    .into_iter()
                    .map(|(id, _)| id)
                    .collect()
            };
            assert_eq!(found(&["dub".into()]), [songs[0], songs[3]]);
            assert_eq!(lib.suggested_tags_status(true, true).unwrap().with_tags, 2);

            // The same recording played from a service is the library's song, not a second one
            let link = "https://tidal.com/track/501";
            let id = rec(1).to_string();
            lib.mark_wanted_uri(link, "", "track", "play", Some(&id), None, &[], 100)
                .unwrap();
            tag(&lib, link, "dub");
            assert_eq!(
                lib.search_wanted_uris_by_suggested_tags(&["dub".into()], true, true, true)
                    .unwrap(),
                []
            );
            assert_eq!(lib.suggested_tags_status(true, true).unwrap().total_songs, 4);

            // One song played from two services: one match, with both its addresses
            for link in ["https://tidal.com/track/601", "https://www.deezer.com/track/602"] {
                let isrc = Some("GBXYZ2200001");
                lib.mark_wanted_uri(link, "", "track", "play", None, isrc, &[], 100)
                    .unwrap();
                tag(&lib, link, "ska");
            }
            let found = lib
                .search_wanted_uris_by_suggested_tags(&["ska".into()], true, true, true)
                .unwrap();
            assert_eq!(found.len(), 1, "{found:?}");
            assert_eq!((found[0].uris.len(), &found[0].uris[0]), (2, &found[0].uri));
        }

        /// A big library stays fast by the plan, not by the clock: identified songs are read through
        /// the index of their identity, in its order, never by reading or sorting every song.
        #[test]
        fn identified_songs_are_read_through_an_index() {
            let lib = Library::open_in_memory().unwrap();
            let conn = lib.lock();
            let plan = |sql: &str, params: usize| -> String {
                let mut q = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
                let steps: Vec<String> = q
                    .query_map(rusqlite::params_from_iter(vec![1i64; params]), |r| r.get(3))
                    .unwrap()
                    .collect::<std::result::Result<_, _>>()
                    .unwrap();
                steps.join("\n")
            };
            for due in ["c.uri IS NULL", "(c.uri IS NULL OR c.next_retry_at <= ?1)"] {
                let sql = &library_recordings_sql(due)[1].replace("LIMIT ?2", "LIMIT 1 + ?1");
                let p = plan(sql, 1);
                assert!(p.contains("USING INDEX tracks_canonical_uri"), "{p}");
                assert!(!p.contains("SCAN t") && !p.contains("TEMP B-TREE"), "{p}");
            }
            let p = plan(&tracks_of_recordings_sql(3), 3);
            assert!(p.contains("INDEX tracks_recording_mbid"), "{p}");
            assert!(p.contains("INDEX tracks_canonical_uri"), "{p}");
            assert!(!p.contains("SCAN t"), "{p}");
        }
    }
}
