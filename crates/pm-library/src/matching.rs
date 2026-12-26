//! MusicBrainz ids for library artists and albums whose tags have none: what decides a match.
//!
//! Tags always win. The lookup never matches on a name alone: an album needs a MusicBrainz
//! release with the same title, the same artist credit and the same number of songs (and every
//! release that fits in one release group); an artist needs its library albums to agree on one
//! credited artist of that name, or, without a matched album, its songs to find recordings of
//! the same title and length by one artist of that name. Anything less stays unmatched.
//!
//! These functions take MusicBrainz's search answers as JSON; the node asks the questions
//! ([`album_query`], [`recording_query`]) through its shared MusicBrainz gate.

use crate::db::{now_unix, Library};
use crate::error::Result;
use pm_model::Mbid;
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use std::collections::HashMap;

/// A song's length on MusicBrainz may differ from the file's by this much.
pub const LENGTH_SLACK_MS: u64 = 3000;

/// A library album, as the lookup sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct AlbumEvidence {
    pub id: i64,
    pub title: String,
    /// The album artist, else the first song's artist.
    pub artist: String,
    /// Songs the library has on it.
    pub tracks: u32,
}

/// A library song, for an artist without a matched album.
#[derive(Debug, Clone, PartialEq)]
pub struct SongEvidence {
    pub title: String,
    pub duration_ms: u64,
}

/// What the lookup decided for an album.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct AlbumDecision {
    pub release_group: Option<Mbid>,
    /// The fitting release's credited artists, for the artist decision.
    pub credits: Vec<(Mbid, String)>,
    /// Why, in a few words (kept with the match).
    pub evidence: String,
}

/// A name as people compare them: lower case, `&` as "and", punctuation as spaces, no leading
/// "the".
pub fn plain_name(s: &str) -> String {
    let s = s.to_lowercase().replace('&', " and ");
    let words: Vec<String> = s
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect();
    let words = match words.first().map(String::as_str) {
        Some("the") if words.len() > 1 => &words[1..],
        _ => &words[..],
    };
    words.join(" ")
}

/// A title as people compare them: [`plain_name`] without "(Deluxe Edition)", "\[Remastered\]"
/// or " - 2011 Remaster". A title that is nothing but brackets keeps them.
pub fn plain_title(s: &str) -> String {
    plain_name(&bare_title(s))
}

/// A title without its edition: no "(Deluxe Edition)", "\[Remastered\]" or " - 2011 Remaster",
/// as typed otherwise. What a search asks for: MusicBrainz's titles carry no such suffix. A title
/// that is nothing but brackets is kept.
pub fn bare_title(s: &str) -> String {
    let mut out = String::new();
    let mut depth = 0u32;
    let head = s.split(" - ").next().unwrap_or(s);
    for c in head.chars() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    let bare = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if plain_name(&bare).is_empty() {
        s.trim().to_string()
    } else {
        bare
    }
}

/// The release search for an album: title and artist, as a Lucene query.
pub fn album_query(a: &AlbumEvidence) -> String {
    format!(
        "release:\"{}\" AND artist:\"{}\"",
        lucene_escape(&bare_title(&a.title)),
        lucene_escape(&a.artist)
    )
}

/// The recording search for a song by `artist`, its length within [`LENGTH_SLACK_MS`].
pub fn recording_query(artist: &str, s: &SongEvidence) -> String {
    format!(
        "recording:\"{}\" AND artist:\"{}\" AND dur:[{} TO {}]",
        lucene_escape(&bare_title(&s.title)),
        lucene_escape(artist),
        s.duration_ms.saturating_sub(LENGTH_SLACK_MS),
        s.duration_ms + LENGTH_SLACK_MS
    )
}

/// The credit as one line ("A feat. B") and each artist in it.
fn credit_fits(credit: &[(Option<Mbid>, String, String)], artist: &str) -> bool {
    let want = plain_name(artist);
    if want.is_empty() {
        return false;
    }
    let line: String = credit
        .iter()
        .map(|(_, name, join)| format!("{name}{join}"))
        .collect();
    plain_name(&line) == want || credit.iter().any(|(_, name, _)| plain_name(name) == want)
}

/// Decide an album from a `release` search answer.
pub fn decide_album(a: &AlbumEvidence, answer: &Value) -> AlbumDecision {
    let title = plain_title(&a.title);
    let mut fits: Vec<(Mbid, Vec<(Mbid, String)>)> = Vec::new();
    for r in answer["releases"].as_array().into_iter().flatten() {
        let count = r["track-count"]
            .as_u64()
            .or_else(|| {
                r["media"]
                    .as_array()
                    .map(|m| m.iter().filter_map(|x| x["track-count"].as_u64()).sum())
            })
            .unwrap_or(0);
        let credit = credits_of(r);
        let Some(group) = mbid_at(&r["release-group"], "id") else {
            continue;
        };
        if count == a.tracks as u64
            && plain_title(r["title"].as_str().unwrap_or_default()) == title
            && credit_fits(&credit, &a.artist)
        {
            let ids = credit
                .into_iter()
                .filter_map(|(id, name, _)| Some((id?, name)))
                .collect();
            fits.push((group, ids));
        }
    }
    let mut groups: Vec<Mbid> = fits.iter().map(|(g, _)| *g).collect();
    groups.sort_by_key(|g| g.to_string());
    groups.dedup();
    match groups.len() {
        0 => AlbumDecision {
            evidence: format!("no release of {} songs by {} with this title", a.tracks, a.artist),
            ..AlbumDecision::default()
        },
        1 => {
            let credits = fits.swap_remove(0).1;
            AlbumDecision {
                release_group: Some(groups[0]),
                credits,
                evidence: format!("a release of {} songs, title and artist", a.tracks),
            }
        }
        n => AlbumDecision {
            evidence: format!("releases that fit are in {n} release groups"),
            ..AlbumDecision::default()
        },
    }
}

/// Artists of `name` credited on a recording search answer's hits (one set per answer).
pub fn recording_artists(name: &str, s: &SongEvidence, answer: &Value) -> Vec<Mbid> {
    let want = plain_name(name);
    let title = plain_title(&s.title);
    let mut out: Vec<Mbid> = Vec::new();
    for r in answer["recordings"].as_array().into_iter().flatten() {
        let close = r["length"]
            .as_u64()
            .is_some_and(|l| l.abs_diff(s.duration_ms) <= LENGTH_SLACK_MS);
        if !close || plain_title(r["title"].as_str().unwrap_or_default()) != title {
            continue;
        }
        for (id, credited, _) in credits_of(r) {
            if let Some(id) = id.filter(|_| plain_name(&credited) == want) {
                if !out.contains(&id) {
                    out.push(id);
                }
            }
        }
    }
    out
}

/// Decide an artist: from its matched albums' credits, else its songs' recording hits. Every
/// piece of evidence must name the same one artist of that name.
pub fn decide_artist(
    name: &str,
    album_credits: &[Vec<(Mbid, String)>],
    song_artists: &[Vec<Mbid>],
) -> (Option<Mbid>, String) {
    let want = plain_name(name);
    let mut from_albums: Vec<Mbid> = Vec::new();
    let mut albums = 0;
    for credits in album_credits {
        let mut here = false;
        for (id, credited) in credits {
            if plain_name(credited) == want {
                here = true;
                if !from_albums.contains(id) {
                    from_albums.push(*id);
                }
            }
        }
        albums += here as usize;
    }
    match from_albums.len() {
        1 => {
            return (
                Some(from_albums[0]),
                format!("credited on {}", plural(albums, "matched album")),
            )
        }
        0 => {}
        _ => {
            return (
                None,
                "matched albums credit different artists of this name".into(),
            )
        }
    }
    let found: Vec<&Vec<Mbid>> = song_artists.iter().filter(|s| !s.is_empty()).collect();
    if found.is_empty() {
        return (None, "no matched album and no song found".into());
    }
    let mut ids: Vec<Mbid> = found.iter().flat_map(|s| s.iter().copied()).collect();
    ids.sort_by_key(|g| g.to_string());
    ids.dedup();
    if ids.len() == 1 {
        (
            Some(ids[0]),
            format!("{} by this artist, same length", plural(found.len(), "song")),
        )
    } else {
        (None, "songs found by different artists of this name".into())
    }
}

/// An unsure answer is asked again after this long, or sooner when the library's evidence grows.
pub const RETRY_UNMATCHED_SECS: i64 = 30 * 24 * 3600;

/// Where an id came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MatchSource {
    /// The files' tags, or MusicBrainz asked by a tagged id.
    Tags,
    /// Looked up by title, artist and song count.
    Lookup,
}

/// An artist's or album's MusicBrainz id (an album's release group) and where it came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MbMatch {
    pub mbid: Mbid,
    pub source: MatchSource,
}

/// A decision to keep: `mbid` None means not sure.
#[derive(Debug, Clone, PartialEq)]
pub struct MatchRow {
    pub mbid: Option<Mbid>,
    pub source: MatchSource,
    pub evidence: String,
    pub credits: Vec<(Mbid, String)>,
    /// An album's songs, an artist's albums, when it was decided.
    pub size: i64,
    pub checked_at: i64,
}

/// How to find an album's release group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlbumAsk {
    /// Tagged: ask for its credits (an artist on it has no id in the tags).
    ReleaseGroup(Mbid),
    /// A tagged release without its release group.
    Release(Mbid),
    /// No id: search by title, artist and song count.
    Search,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AlbumTask {
    pub key: String,
    pub album: AlbumEvidence,
    pub ask: AlbumAsk,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ArtistTask {
    pub id: i64,
    pub key: String,
    pub name: String,
    /// Its albums' keys; the artist is decided once each has an answer.
    pub albums: Vec<String>,
}

/// What still needs asking.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct MatchPlan {
    pub albums: Vec<AlbumTask>,
    /// Artists whose albums are all answered.
    pub artists: Vec<ArtistTask>,
}

/// How many have an id, by where it came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub struct KindCounts {
    pub total: u64,
    pub tags: u64,
    pub lookup: u64,
    pub unmatched: u64,
    pub pending: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub struct MatchCounts {
    pub artists: KindCounts,
    pub albums: KindCounts,
}

/// The key an album's answer is kept under: two editions with different songs are two albums.
pub fn album_key(title: &str, artist: &str, tracks: i64) -> String {
    format!("{}\u{1f}{}\u{1f}{tracks}", plain_title(title), plain_name(artist))
}

fn fresh(row: Option<&MatchRow>, size: i64, now: i64) -> bool {
    row.is_some_and(|r| r.mbid.is_some() || (r.size == size && now - r.checked_at < RETRY_UNMATCHED_SECS))
}

/// A library album as the matcher reads it.
struct AlbumRow {
    id: i64,
    title: String,
    artist: String,
    tracks: i64,
    release_group: Option<Mbid>,
    release: Option<Mbid>,
    untagged_artist: bool,
}

/// A library artist as the matcher reads it.
struct ArtistRow {
    id: i64,
    name: String,
    mbid: Option<Mbid>,
    albums: Vec<i64>,
}

type BackfillFpRow = (i64, String, Option<i64>, Option<String>, Option<String>, String);

struct BackfillInputs {
    raw_releases: Vec<String>,
    album_releases: HashMap<i64, Vec<String>>,
    track_fps: Vec<BackfillFpRow>,
    albums: Vec<AlbumRow>,
    tag_artists: std::collections::HashSet<String>,
    existing_positive_artists: std::collections::HashSet<String>,
    existing_positive_albums: std::collections::HashSet<String>,
}

impl Library {
    fn match_rows(&self, kind: &str) -> Result<HashMap<String, MatchRow>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT key, mbid, source, evidence, credits, size, checked_at FROM mb_matches WHERE kind = ?1",
        )?;
        let rows = stmt.query_map(params![kind], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
            ))
        })?;
        let mut out = HashMap::new();
        for r in rows {
            let (key, mbid, source, evidence, credits, size, checked_at) = r?;
            out.insert(key, row_of(mbid, &source, evidence, &credits, size, checked_at));
        }
        Ok(out)
    }

    fn match_row(&self, kind: &str, key: &str) -> Result<Option<MatchRow>> {
        Ok(self
            .lock()
            .query_row(
                "SELECT mbid, source, evidence, credits, size, checked_at FROM mb_matches WHERE kind = ?1 AND key = ?2",
                params![kind, key],
                |r| {
                    Ok(row_of(
                        r.get(0)?,
                        &r.get::<_, String>(1)?,
                        r.get(2)?,
                        &r.get::<_, String>(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .optional()?)
    }

    /// Keep a decision (`kind` is `artist` or `album`).
    pub fn save_match(&self, kind: &str, key: &str, row: &MatchRow) -> Result<()> {
        let credits: Vec<(String, &str)> = row
            .credits
            .iter()
            .map(|(m, n)| (m.to_string(), n.as_str()))
            .collect();
        self.lock().execute(
            "INSERT INTO mb_matches(kind, key, mbid, source, evidence, credits, size, checked_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(kind, key) DO UPDATE SET mbid = excluded.mbid, source = excluded.source,
             evidence = excluded.evidence, credits = excluded.credits, size = excluded.size,
             checked_at = excluded.checked_at",
            params![
                kind,
                key,
                row.mbid.map(|m| m.to_string()),
                source_name(row.source),
                row.evidence,
                serde_json::to_string(&credits).unwrap_or_else(|_| "[]".into()),
                row.size,
                row.checked_at
            ],
        )?;
        Ok(())
    }

    /// Every album, or just `only` (split so `Some(id)` uses `albums` primary key directly).
    fn albums_for_matching(&self, only: Option<i64>) -> Result<Vec<AlbumRow>> {
        let conn = self.lock();
        let row_map = |r: &rusqlite::Row<'_>| -> rusqlite::Result<AlbumRow> {
            Ok(AlbumRow {
                id: r.get(0)?,
                title: r.get(1)?,
                artist: r.get(2)?,
                tracks: r.get(3)?,
                release_group: r.get::<_, Option<String>>(4)?.and_then(|m| Mbid::parse(&m).ok()),
                release: r.get::<_, Option<String>>(5)?.and_then(|m| Mbid::parse(&m).ok()),
                untagged_artist: r.get(6)?,
            })
        };
        let cols = "SELECT al.id, al.title,
                    COALESCE(al.album_artist, (SELECT a.name FROM tracks t
                        JOIN track_artists ta ON ta.track_id = t.id JOIN artists a ON a.id = ta.artist_id
                        WHERE t.album_id = al.id ORDER BY t.disc_no, t.track_no, ta.position LIMIT 1), ''),
                    (SELECT COUNT(*) FROM tracks t WHERE t.album_id = al.id),
                    al.release_group_mbid, al.release_mbid,
                    EXISTS (SELECT 1 FROM tracks t JOIN track_artists ta ON ta.track_id = t.id
                        JOIN artists a ON a.id = ta.artist_id WHERE t.album_id = al.id AND a.mbid IS NULL)
             FROM albums al";
        if let Some(id) = only {
            let mut stmt = conn.prepare_cached(&format!("{cols} WHERE al.id = ?1"))?;
            let rows = stmt.query_map(params![id], row_map)?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        } else {
            let mut stmt = conn.prepare_cached(&format!("{cols} ORDER BY al.id"))?;
            let rows = stmt.query_map([], row_map)?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        }
    }

    /// Artists without an id in the tags, one per plain name (artists whose names differ only
    /// in case or "The" are one answer): the first row's id and name, and all their albums.
    fn untagged_artists(&self) -> Result<Vec<ArtistRow>> {
        let mut out: Vec<ArtistRow> = Vec::new();
        let mut at: HashMap<String, usize> = HashMap::new();
        for a in self.artists_for_matching()? {
            let key = plain_name(&a.name);
            if a.mbid.is_some() || key.is_empty() || a.id == crate::UNKNOWN_ARTIST_ID {
                continue;
            }
            match at.get(&key) {
                Some(&i) => {
                    for al in a.albums {
                        if !out[i].albums.contains(&al) {
                            out[i].albums.push(al);
                        }
                    }
                }
                None => {
                    at.insert(key, out.len());
                    out.push(a);
                }
            }
        }
        Ok(out)
    }

    fn artists_for_matching(&self) -> Result<Vec<ArtistRow>> {
        let conn = self.lock();
        let mut albums: HashMap<i64, Vec<i64>> = HashMap::new();
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT ta.artist_id, t.album_id FROM track_artists ta JOIN tracks t ON t.id = ta.track_id
             WHERE t.album_id IS NOT NULL",
        )?;
        for r in stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (artist, album) = r?;
            albums.entry(artist).or_default().push(album);
        }
        let mut stmt = conn.prepare_cached(
            "SELECT a.id, a.name, a.mbid FROM artists a
             WHERE EXISTS (SELECT 1 FROM track_artists ta WHERE ta.artist_id = a.id) ORDER BY a.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        let mut out = Vec::new();
        for r in rows {
            let (id, name, mbid) = r?;
            out.push(ArtistRow {
                id,
                name,
                mbid: mbid.and_then(|m| Mbid::parse(&m).ok()),
                albums: albums.remove(&id).unwrap_or_default(),
            });
        }
        Ok(out)
    }

    /// What the matcher still has to ask, albums first; artists only once their albums are
    /// answered.
    pub fn match_plan(&self, now: i64) -> Result<MatchPlan> {
        let album_rows = self.match_rows("album")?;
        let artist_rows = self.match_rows("artist")?;
        let albums = self.albums_for_matching(None)?;
        let mut key_of: HashMap<i64, String> = HashMap::new();
        let mut plan = MatchPlan::default();
        let mut pending: std::collections::HashSet<String> = Default::default();
        for a in &albums {
            let key = album_key(&a.title, &a.artist, a.tracks);
            key_of.insert(a.id, key.clone());
            let ask = match (a.release_group, a.release) {
                (Some(_), _) if !a.untagged_artist => continue,
                (Some(g), _) => AlbumAsk::ReleaseGroup(g),
                (None, Some(r)) => AlbumAsk::Release(r),
                (None, None) if a.artist.trim().is_empty() || a.tracks == 0 => continue,
                (None, None) => AlbumAsk::Search,
            };
            if fresh(album_rows.get(&key), a.tracks, now) || !pending.insert(key.clone()) {
                continue;
            }
            plan.albums.push(AlbumTask {
                key,
                album: AlbumEvidence {
                    id: a.id,
                    title: a.title.clone(),
                    artist: a.artist.clone(),
                    tracks: a.tracks as u32,
                },
                ask,
            });
        }
        for a in self.untagged_artists()? {
            let key = plain_name(&a.name);
            if fresh(artist_rows.get(&key), a.albums.len() as i64, now) {
                continue;
            }
            let keys: Vec<String> = a.albums.iter().filter_map(|id| key_of.get(id).cloned()).collect();
            if keys.iter().any(|k| pending.contains(k)) {
                continue;
            }
            plan.artists.push(ArtistTask {
                id: a.id,
                key,
                name: a.name,
                albums: keys,
            });
        }
        Ok(plan)
    }

    /// The credits kept with these albums' answers (tagged release groups' too).
    pub fn album_credits(&self, keys: &[String]) -> Result<Vec<Vec<(Mbid, String)>>> {
        let mut out = Vec::new();
        for k in keys {
            if let Some(r) = self.match_row("album", k)? {
                out.push(r.credits);
            }
        }
        Ok(out)
    }

    /// An artist's MusicBrainz id: from the tags, else a lookup's.
    pub fn artist_match(&self, artist_id: i64) -> Result<Option<MbMatch>> {
        let row: Option<(String, Option<String>)> = self
            .lock()
            .query_row(
                "SELECT name, mbid FROM artists WHERE id = ?1",
                params![artist_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((name, mbid)) = row else {
            return Ok(None);
        };
        if let Some(m) = mbid.and_then(|m| Mbid::parse(&m).ok()) {
            return Ok(Some(MbMatch {
                mbid: m,
                source: MatchSource::Tags,
            }));
        }
        Ok(self.match_row("artist", &plain_name(&name))?.and_then(|r| {
            Some(MbMatch {
                mbid: r.mbid?,
                source: r.source,
            })
        }))
    }

    /// An album's release group: from the tags, else asked by its tagged release, else a
    /// lookup's.
    pub fn album_match(&self, album_id: i64) -> Result<Option<MbMatch>> {
        let Some(a) = self.albums_for_matching(Some(album_id))?.into_iter().next() else {
            return Ok(None);
        };
        if let Some(m) = a.release_group {
            return Ok(Some(MbMatch {
                mbid: m,
                source: MatchSource::Tags,
            }));
        }
        Ok(self
            .match_row("album", &album_key(&a.title, &a.artist, a.tracks))?
            .and_then(|r| {
                Some(MbMatch {
                    mbid: r.mbid?,
                    source: r.source,
                })
            }))
    }

    fn collect_credit_artist_rows(
        credits: &[(Mbid, String)],
        album_artists: &[String],
        album_keys: &[String],
        tagged_artists: &std::collections::HashSet<String>,
        existing_positive_artists: &mut std::collections::HashSet<String>,
        now: i64,
        out: &mut Vec<(String, MatchRow)>,
    ) {
        let allowed_names: std::collections::HashSet<String> =
            album_artists.iter().map(|n| plain_name(n)).collect();
        for (mbid, name) in credits {
            let key = plain_name(name);
            if key.is_empty()
                || (!allowed_names.is_empty() && !allowed_names.contains(&key))
                || tagged_artists.contains(&key)
                || existing_positive_artists.contains(&key)
            {
                continue;
            }
            existing_positive_artists.insert(key.clone());
            out.push((
                key,
                MatchRow {
                    mbid: Some(*mbid),
                    source: MatchSource::Lookup,
                    evidence: "from track identification".into(),
                    credits: Vec::new(),
                    size: album_keys.len().max(1) as i64,
                    checked_at: now,
                },
            ));
        }
    }

    fn save_matches_batch(&self, rows: &[(&'static str, String, MatchRow)]) -> Result<usize> {
        if rows.is_empty() {
            return Ok(0);
        }
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let mut check =
            tx.prepare_cached("SELECT 1 FROM mb_matches WHERE kind = ?1 AND key = ?2 AND mbid IS NOT NULL")?;
        let mut upsert = tx.prepare_cached(
            "INSERT INTO mb_matches(kind, key, mbid, source, evidence, credits, size, checked_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(kind, key) DO UPDATE SET mbid = excluded.mbid, source = excluded.source,
             evidence = excluded.evidence, credits = excluded.credits, size = excluded.size,
             checked_at = excluded.checked_at",
        )?;
        let mut saved = 0;
        for (kind, key, row) in rows {
            let already: bool = check
                .query_row(params![*kind, key], |r| r.get::<_, i64>(0))
                .optional()?
                .is_some();
            if already {
                continue;
            }
            let credits: Vec<(String, &str)> = row
                .credits
                .iter()
                .map(|(m, n)| (m.to_string(), n.as_str()))
                .collect();
            upsert.execute(params![
                *kind,
                key,
                row.mbid.map(|m| m.to_string()),
                source_name(row.source),
                row.evidence,
                serde_json::to_string(&credits).unwrap_or_else(|_| "[]".into()),
                row.size,
                row.checked_at,
            ])?;
            saved += 1;
        }
        drop(check);
        drop(upsert);
        tx.commit()?;
        Ok(saved)
    }

    /// Cached release lookup JSON saved by `identify` (`identify_mb_cache`), if any.
    pub fn identify_mb_cached_release(&self, release: Mbid) -> Result<Option<Value>> {
        let needle = format!("%release/{}%", release);
        let body: Option<String> = self
            .lock()
            .query_row(
                "SELECT body FROM identify_mb_cache WHERE key LIKE ?1 AND body IS NOT NULL ORDER BY fetched_at DESC LIMIT 1",
                params![needle],
                |r| r.get(0),
            )
            .optional()?;
        Ok(body.and_then(|b| serde_json::from_str::<Value>(&b).ok()))
    }

    /// Keep album (`release-group`) and artist MBIDs from a fitting release returned by `identify`,
    /// looking up only the release's albums and credited artist names rather than scanning the library.
    pub fn save_matches_from_identify_release(
        &self,
        track_ids: &[i64],
        release: &Value,
        now: i64,
    ) -> Result<usize> {
        if track_ids.is_empty() {
            return Ok(0);
        }
        let (group, credits) = looked_up(release, None);
        if group.is_none() && credits.is_empty() {
            return Ok(0);
        }
        let mut credit_keys: Vec<String> = credits
            .iter()
            .map(|(_, n)| plain_name(n))
            .filter(|k| !k.is_empty())
            .collect();
        credit_keys.sort();
        credit_keys.dedup();
        let (album_ids, artist_names, tagged_artists, mut existing_positive_artists) = {
            let conn = self.lock();
            let placeholders = std::iter::repeat_n("?", track_ids.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut album_stmt = conn.prepare(&format!(
                "SELECT DISTINCT album_id FROM tracks WHERE id IN ({placeholders}) AND album_id IS NOT NULL"
            ))?;
            let album_ids: Vec<i64> = album_stmt
                .query_map(rusqlite::params_from_iter(track_ids.iter()), |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            let mut artist_stmt = conn.prepare(&format!(
                "SELECT DISTINCT a.name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                 WHERE ta.track_id IN ({placeholders})"
            ))?;
            let artist_names: Vec<String> = artist_stmt
                .query_map(rusqlite::params_from_iter(track_ids.iter()), |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            let mut tagged = std::collections::HashSet::new();
            if !credit_keys.is_empty() {
                let credit_set: std::collections::HashSet<&str> =
                    credit_keys.iter().map(String::as_str).collect();
                let mut tstmt = conn.prepare_cached("SELECT name FROM artists WHERE mbid IS NOT NULL")?;
                for r in tstmt.query_map([], |r| r.get::<_, String>(0))? {
                    let k = plain_name(&r?);
                    if credit_set.contains(k.as_str()) {
                        tagged.insert(k);
                    }
                }
            }
            let mut existing = std::collections::HashSet::new();
            for chunk in credit_keys.chunks(500) {
                let ph = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let mut mstmt = conn.prepare(&format!(
                    "SELECT key FROM mb_matches WHERE kind = 'artist' AND mbid IS NOT NULL AND key IN ({ph})"
                ))?;
                for r in mstmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
                    r.get::<_, String>(0)
                })? {
                    existing.insert(r?);
                }
            }
            (album_ids, artist_names, tagged, existing)
        };
        let mut pending: Vec<(&'static str, String, MatchRow)> = Vec::new();
        let mut matched_album_keys = Vec::new();
        for album_id in album_ids {
            let Some(a) = self.albums_for_matching(Some(album_id))?.into_iter().next() else {
                continue;
            };
            let key = album_key(&a.title, &a.artist, a.tracks);
            matched_album_keys.push(key.clone());
            if a.release_group.is_none() {
                if let Some(rg) = group {
                    pending.push((
                        "album",
                        key,
                        MatchRow {
                            mbid: Some(rg),
                            source: MatchSource::Lookup,
                            evidence: "from track identification".into(),
                            credits: credits.clone(),
                            size: a.tracks,
                            checked_at: now,
                        },
                    ));
                }
            }
        }
        let mut artist_rows = Vec::new();
        Self::collect_credit_artist_rows(
            &credits,
            &artist_names,
            &matched_album_keys,
            &tagged_artists,
            &mut existing_positive_artists,
            now,
            &mut artist_rows,
        );
        for (key, row) in artist_rows {
            pending.push(("artist", key, row));
        }
        self.save_matches_batch(&pending)
    }

    fn read_backfill_inputs(&self) -> Result<BackfillInputs> {
        let (raw_releases, album_releases, track_fps, tag_artists) = {
            let conn = self.lock();
            let mut rel_stmt = conn.prepare(
                "SELECT body FROM identify_mb_cache WHERE key LIKE '%/release/%' AND body IS NOT NULL ORDER BY fetched_at DESC",
            )?;
            let raw_releases: Vec<String> = rel_stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<std::result::Result<_, _>>()?;
            let mut st_stmt = conn.prepare(
                "SELECT DISTINCT t.album_id, st.release_mbid
                 FROM identify_state st
                 JOIN tracks t ON t.id = st.track_id
                 WHERE t.album_id IS NOT NULL AND st.release_mbid IS NOT NULL",
            )?;
            let mut album_releases: HashMap<i64, Vec<String>> = HashMap::new();
            for row in st_stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
                let (aid, rel) = row?;
                let list = album_releases.entry(aid).or_default();
                if !list.contains(&rel) {
                    list.push(rel);
                }
            }
            let mut fp_stmt = conn.prepare(&format!(
                "SELECT t.id, COALESCE(t.recording_mbid, substr(t.canonical_uri, 35)), t.album_id, al.title,
                        (SELECT a.name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                         WHERE ta.track_id = t.id ORDER BY ta.position LIMIT 1),
                        fp.lookup_json
                 FROM tracks t
                 JOIN files f ON f.track_id = t.id AND +f.missing = 0
                 JOIN identify_file_keys k ON k.path = f.path
                 JOIN fingerprints fp ON fp.file_key = k.file_key
                 LEFT JOIN albums al ON al.id = t.album_id
                 WHERE (t.recording_mbid IS NOT NULL OR ({})) AND fp.lookup_json IS NOT NULL",
                crate::suggested_tags::identified_recording()
            ))?;
            let track_fps: Vec<BackfillFpRow> = fp_stmt
                .query_map([], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
                })?
                .collect::<std::result::Result<_, _>>()?;
            let mut ar_stmt = conn.prepare_cached("SELECT name FROM artists WHERE mbid IS NOT NULL")?;
            let tag_artists: std::collections::HashSet<String> = ar_stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .filter_map(|r| r.ok().map(|n| plain_name(&n)))
                .collect();
            (raw_releases, album_releases, track_fps, tag_artists)
        };
        let albums = self.albums_for_matching(None)?;
        let existing_positive_artists: std::collections::HashSet<String> = self
            .match_rows("artist")?
            .into_iter()
            .filter(|(_, r)| r.mbid.is_some())
            .map(|(k, _)| k)
            .collect();
        let existing_positive_albums: std::collections::HashSet<String> = self
            .match_rows("album")?
            .into_iter()
            .filter(|(_, r)| r.mbid.is_some())
            .map(|(k, _)| k)
            .collect();
        Ok(BackfillInputs {
            raw_releases,
            album_releases,
            track_fps,
            albums,
            tag_artists,
            existing_positive_artists,
            existing_positive_albums,
        })
    }

    fn compute_backfill_rows(inputs: BackfillInputs, now: i64) -> Vec<(&'static str, String, MatchRow)> {
        let BackfillInputs {
            raw_releases,
            album_releases,
            track_fps,
            albums,
            tag_artists,
            mut existing_positive_artists,
            mut existing_positive_albums,
        } = inputs;

        let mut cached_releases: HashMap<String, Value> = HashMap::new();
        for raw in raw_releases {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(id) = val["id"].as_str() {
                    cached_releases.entry(id.to_string()).or_insert(val);
                }
            }
        }

        let albums_by_id: HashMap<i64, &AlbumRow> = albums.iter().map(|a| (a.id, a)).collect();
        let mut pending: Vec<(&'static str, String, MatchRow)> = Vec::new();

        // 1. From tagged or identify_state release_mbid + cached MusicBrainz release lookup.
        for a in &albums {
            let key = album_key(&a.title, &a.artist, a.tracks);
            let album_already_matched = a.release_group.is_some() || existing_positive_albums.contains(&key);
            if album_already_matched && tag_artists.contains(&plain_name(&a.artist)) {
                continue;
            }
            let mut candidate_rels: Vec<String> = Vec::new();
            if let Some(r) = a.release {
                candidate_rels.push(r.to_string());
            }
            if let Some(rels) = album_releases.get(&a.id) {
                for r in rels {
                    if !candidate_rels.contains(r) {
                        candidate_rels.push(r.clone());
                    }
                }
            }
            type ReleaseLookup = (Option<Mbid>, Vec<(Mbid, String)>);
            let looked: Vec<ReleaseLookup> = candidate_rels
                .iter()
                .filter_map(|r| cached_releases.get(r).map(|v| looked_up(v, None)))
                .collect();
            let groups: Vec<Mbid> = looked.iter().filter_map(|(g, _)| *g).collect();
            if !album_already_matched && !groups.is_empty() && groups.iter().all(|g| *g == groups[0]) {
                let credits = looked
                    .iter()
                    .flat_map(|(_, c)| c.iter().cloned())
                    .collect::<Vec<_>>();
                existing_positive_albums.insert(key.clone());
                pending.push((
                    "album",
                    key.clone(),
                    MatchRow {
                        mbid: Some(groups[0]),
                        source: MatchSource::Lookup,
                        evidence: "from track identification".into(),
                        credits: credits.clone(),
                        size: a.tracks,
                        checked_at: now,
                    },
                ));
                let artist_names = vec![a.artist.clone()];
                let mut artist_rows = Vec::new();
                Self::collect_credit_artist_rows(
                    &credits,
                    &artist_names,
                    &[key],
                    &tag_artists,
                    &mut existing_positive_artists,
                    now,
                    &mut artist_rows,
                );
                for (ak, ar) in artist_rows {
                    pending.push(("artist", ak, ar));
                }
            } else if !looked.is_empty() {
                let credits: Vec<(Mbid, String)> = looked.into_iter().flat_map(|(_, c)| c).collect();
                let artist_names = vec![a.artist.clone()];
                let mut artist_rows = Vec::new();
                Self::collect_credit_artist_rows(
                    &credits,
                    &artist_names,
                    &[key],
                    &tag_artists,
                    &mut existing_positive_artists,
                    now,
                    &mut artist_rows,
                );
                for (ak, ar) in artist_rows {
                    pending.push(("artist", ak, ar));
                }
            }
        }

        // 2. From AcoustID fingerprint lookup_json when recording matches unambiguous artist/release-group.
        for (_tid, rec_id, album_id, album_title, artist_name, json) in track_fps {
            let Ok(answer) = serde_json::from_str::<crate::identify::LookupResponse>(&json) else {
                continue;
            };
            let Some(rec) = answer
                .results
                .iter()
                .flat_map(|r| r.recordings.iter())
                .find(|rec| rec.id == rec_id)
            else {
                continue;
            };
            if rec.artists.len() == 1 {
                if let (Some(aid), Some(local_name)) = (
                    rec.artists[0].id.as_deref().and_then(|s| Mbid::parse(s).ok()),
                    artist_name.as_deref(),
                ) {
                    let key = plain_name(local_name);
                    if !key.is_empty()
                        && key == plain_name(&rec.artists[0].name)
                        && !tag_artists.contains(&key)
                        && !existing_positive_artists.contains(&key)
                    {
                        existing_positive_artists.insert(key.clone());
                        pending.push((
                            "artist",
                            key,
                            MatchRow {
                                mbid: Some(aid),
                                source: MatchSource::Lookup,
                                evidence: "from track fingerprint".into(),
                                credits: Vec::new(),
                                size: 1,
                                checked_at: now,
                            },
                        ));
                    }
                }
            }
            if rec.releasegroups.len() == 1 {
                if let (Some(aid), Some(rg_mbid)) = (album_id, Mbid::parse(&rec.releasegroups[0].id).ok()) {
                    if let Some(a) = albums_by_id.get(&aid) {
                        let a_key = album_key(&a.title, &a.artist, a.tracks);
                        if a.release_group.is_none() && !existing_positive_albums.contains(&a_key) {
                            let agrees = rec.releasegroups[0]
                                .title
                                .as_deref()
                                .or(album_title.as_deref())
                                .is_none_or(|rt| plain_name(rt) == plain_name(&a.title));
                            if agrees {
                                existing_positive_albums.insert(a_key.clone());
                                pending.push((
                                    "album",
                                    a_key,
                                    MatchRow {
                                        mbid: Some(rg_mbid),
                                        source: MatchSource::Lookup,
                                        evidence: "from track fingerprint".into(),
                                        credits: Vec::new(),
                                        size: a.tracks,
                                        checked_at: now,
                                    },
                                ));
                            }
                        }
                    }
                }
            }
        }
        pending
    }

    /// Backfill `mb_matches` for albums and artists from what `identify` already cached
    /// (`identify_mb_cache`, `identify_state.release_mbid`, and `fingerprints.lookup_json`),
    /// reading under the outer [`LibraryLock`](crate::LibraryLock), parsing JSON without holding it, and writing in
    /// short batches under it.
    pub fn backfill_matches_from_identify_with_lock(
        lib_lock: &crate::LibraryLock,
        now: i64,
    ) -> Result<usize> {
        let inputs = {
            let lib = lib_lock.lock().expect("library poisoned");
            lib.read_backfill_inputs()?
        };
        let pending = Self::compute_backfill_rows(inputs, now);
        let mut saved = 0usize;
        for chunk in pending.chunks(200) {
            let lib = lib_lock.lock().expect("library poisoned");
            saved += lib.save_matches_batch(chunk)?;
        }
        Ok(saved)
    }

    /// Backfill `mb_matches` for albums and artists from what `identify` already cached
    /// (`identify_mb_cache`, `identify_state.release_mbid`, and `fingerprints.lookup_json`),
    /// never overwriting existing file-tag IDs or already-positive `mb_matches`.
    pub fn backfill_matches_from_identify(&self, now: i64) -> Result<usize> {
        let inputs = self.read_backfill_inputs()?;
        let pending = Self::compute_backfill_rows(inputs, now);
        self.save_matches_batch(&pending)
    }

    /// How much of the library has ids, and from where.
    pub fn match_counts(&self) -> Result<MatchCounts> {
        let now = now_unix();
        let album_rows = self.match_rows("album")?;
        let artist_rows = self.match_rows("artist")?;
        let mut c = MatchCounts::default();
        for a in self.albums_for_matching(None)? {
            let k = &mut c.albums;
            k.total += 1;
            let row = album_rows.get(&album_key(&a.title, &a.artist, a.tracks));
            match (a.release_group, row) {
                (Some(_), _) => k.tags += 1,
                (None, Some(r)) if r.mbid.is_some() => match r.source {
                    MatchSource::Tags => k.tags += 1,
                    MatchSource::Lookup => k.lookup += 1,
                },
                (None, Some(r)) if fresh(Some(r), a.tracks, now) => k.unmatched += 1,
                _ if a.artist.trim().is_empty() || a.tracks == 0 => k.unmatched += 1,
                _ => k.pending += 1,
            }
        }
        let groups: HashMap<String, i64> = self
            .untagged_artists()?
            .into_iter()
            .map(|a| (plain_name(&a.name), a.albums.len() as i64))
            .collect();
        for a in self.artists_for_matching()? {
            let k = &mut c.artists;
            k.total += 1;
            let key = plain_name(&a.name);
            let row = artist_rows.get(&key);
            let size = groups.get(&key).copied().unwrap_or(a.albums.len() as i64);
            match (a.mbid, row) {
                (Some(_), _) => k.tags += 1,
                (None, Some(r)) if r.mbid.is_some() => k.lookup += 1,
                (None, Some(r)) if fresh(Some(r), size, now) => k.unmatched += 1,
                _ if key.is_empty() => k.unmatched += 1,
                _ => k.pending += 1,
            }
        }
        Ok(c)
    }
}

fn source_name(s: MatchSource) -> &'static str {
    match s {
        MatchSource::Tags => "tags",
        MatchSource::Lookup => "lookup",
    }
}

fn row_of(
    mbid: Option<String>,
    source: &str,
    evidence: String,
    credits: &str,
    size: i64,
    checked_at: i64,
) -> MatchRow {
    let credits: Vec<(String, String)> = serde_json::from_str(credits).unwrap_or_default();
    MatchRow {
        mbid: mbid.and_then(|m| Mbid::parse(&m).ok()),
        source: if source == "tags" {
            MatchSource::Tags
        } else {
            MatchSource::Lookup
        },
        evidence,
        credits: credits
            .into_iter()
            .filter_map(|(m, n)| Some((Mbid::parse(&m).ok()?, n)))
            .collect(),
        size,
        checked_at,
    }
}

/// The release group and credits of a release (`inc=release-groups+artist-credits`) or a
/// release group (`inc=artist-credits`, `group` is the one asked) looked up by id.
pub fn looked_up(answer: &Value, group: Option<Mbid>) -> (Option<Mbid>, Vec<(Mbid, String)>) {
    let group = group.or_else(|| mbid_at(&answer["release-group"], "id"));
    let credits = credits_of(answer)
        .into_iter()
        .filter_map(|(id, name, _)| Some((id?, name)))
        .collect();
    (group, credits)
}

/// Escape Lucene special characters inside a quoted phrase.
pub fn lucene_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if "+-&|!(){}[]^\"~*?:\\/".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn mbid_at(v: &Value, key: &str) -> Option<Mbid> {
    v[key].as_str().and_then(|s| Mbid::parse(s).ok())
}

/// An `artist-credit`: each artist's id, the name as credited, and the join phrase after it.
fn credits_of(v: &Value) -> Vec<(Option<Mbid>, String, String)> {
    v["artist-credit"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            (
                mbid_at(&c["artist"], "id"),
                c["name"]
                    .as_str()
                    .or(c["artist"]["name"].as_str())
                    .unwrap_or_default()
                    .to_string(),
                c["joinphrase"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect()
}

fn plural(n: usize, what: &str) -> String {
    if n == 1 {
        format!("1 {what}")
    } else {
        format!("{n} {what}s")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const RG1: &str = "0b5d3e2b-4b0c-4d5f-9d4b-1e9a2b3c4d5e";
    const RG2: &str = "1c6e4f3c-5c1d-4e6a-8e5c-2f0b3c4d5e6f";
    const A1: &str = "2d7f5a4d-6d2e-4f7b-9f6d-3a1c4d5e6f70";
    const A2: &str = "3e8a6b5e-7e3f-4a8c-8a7e-4b2d5e6f7081";

    fn release(title: &str, tracks: u64, rg: &str, credit: Value) -> Value {
        json!({"title": title, "track-count": tracks, "release-group": {"id": rg}, "artist-credit": credit})
    }

    fn by(name: &str, id: &str) -> Value {
        json!([{"name": name, "joinphrase": "", "artist": {"id": id, "name": name}}])
    }

    fn album(title: &str, artist: &str, tracks: u32) -> AlbumEvidence {
        AlbumEvidence {
            id: 1,
            title: title.into(),
            artist: artist.into(),
            tracks,
        }
    }

    #[test]
    fn names_and_titles_compare_plainly() {
        assert_eq!(plain_name("The Beatles"), "beatles");
        assert_eq!(plain_name("Simon & Garfunkel"), plain_name("Simon and Garfunkel"));
        assert_eq!(plain_name("AC/DC"), "ac dc");
        assert_eq!(plain_name("The The"), "the");
        assert_eq!(plain_title("OK Computer (Deluxe Edition)"), "ok computer");
        assert_eq!(plain_title("Abbey Road - 2019 Remix"), "abbey road");
        assert_eq!(plain_title("[Untitled]"), "untitled");
        assert_eq!(plain_title("Björk Live"), "björk live");
        assert_eq!(bare_title("Zahltag (Deluxe Edition)"), "Zahltag");
        assert_eq!(bare_title("Abbey Road - 2019 Remix"), "Abbey Road");
        assert_eq!(bare_title("Who  Made Who [Remastered]"), "Who Made Who");
        assert_eq!(bare_title("[Untitled]"), "[Untitled]");
    }

    #[test]
    fn an_album_matches_on_title_artist_and_song_count() {
        let a = album("Zahltag (Deluxe)", "7 Dollar Taxi", 12);
        let answer = json!({"releases": [
            release("Zahltag", 11, RG2, by("7 Dollar Taxi", A1)),
            release("Zahltag", 12, RG1, by("7 Dollar Taxi", A1)),
            release("Zahltag", 12, RG1, by("7 Dollar Taxi", A1)),
            release("Zahltag", 12, RG2, by("Someone Else", A2)),
        ]});
        let d = decide_album(&a, &answer);
        assert_eq!(d.release_group, Some(Mbid::parse(RG1).unwrap()));
        assert_eq!(
            d.credits,
            vec![(Mbid::parse(A1).unwrap(), "7 Dollar Taxi".to_string())]
        );
    }

    #[test]
    fn an_album_with_another_song_count_or_two_groups_stays_unmatched() {
        let a = album("Greatest Hits", "Queen", 14);
        let fewer = json!({"releases": [release("Greatest Hits", 17, RG1, by("Queen", A1))]});
        let d = decide_album(&a, &fewer);
        assert_eq!(d.release_group, None);
        assert!(d.evidence.contains("no release of 14 songs"), "{}", d.evidence);
        let two = json!({"releases": [
            release("Greatest Hits", 14, RG1, by("Queen", A1)),
            release("Greatest Hits", 14, RG2, by("Queen", A1)),
        ]});
        let d = decide_album(&a, &two);
        assert_eq!(d.release_group, None);
        assert!(d.evidence.contains("2 release groups"), "{}", d.evidence);
    }

    #[test]
    fn an_album_credited_to_several_artists_fits_either_way() {
        let credit = json!([
            {"name": "Simon", "joinphrase": " & ", "artist": {"id": A1, "name": "Simon"}},
            {"name": "Garfunkel", "joinphrase": "", "artist": {"id": A2, "name": "Garfunkel"}}
        ]);
        let answer = json!({"releases": [release("Bookends", 12, RG1, credit)]});
        for artist in ["Simon and Garfunkel", "Simon"] {
            let d = decide_album(&album("Bookends", artist, 12), &answer);
            assert_eq!(d.release_group, Some(Mbid::parse(RG1).unwrap()), "{artist}");
        }
        assert_eq!(
            decide_album(&album("Bookends", "Art", 12), &answer).release_group,
            None
        );
    }

    #[test]
    fn a_song_count_from_the_media_counts() {
        let r = json!({"title": "Double", "media": [{"track-count": 10}, {"track-count": 8}],
            "release-group": {"id": RG1}, "artist-credit": by("X", A1)});
        let d = decide_album(&album("Double", "X", 18), &json!({"releases": [r]}));
        assert_eq!(d.release_group, Some(Mbid::parse(RG1).unwrap()));
    }

    #[test]
    fn an_artist_takes_the_id_its_albums_agree_on() {
        let a1 = Mbid::parse(A1).unwrap();
        let a2 = Mbid::parse(A2).unwrap();
        let credits = vec![
            vec![(a1, "7 Dollar Taxi".to_string())],
            vec![(a1, "7 Dollar Taxi".to_string()), (a2, "Guest".to_string())],
        ];
        let (m, why) = decide_artist("7 Dollar Taxi", &credits, &[]);
        assert_eq!(m, Some(a1));
        assert!(why.contains("2 matched albums"), "{why}");
        // Two artists of the same name on different albums: not sure
        let split = vec![
            vec![(a1, "Nirvana".to_string())],
            vec![(a2, "Nirvana".to_string())],
        ];
        assert_eq!(decide_artist("Nirvana", &split, &[]).0, None);
    }

    #[test]
    fn a_name_alone_never_matches() {
        // No album and no song: nothing to go on
        assert_eq!(decide_artist("John Smith", &[], &[]).0, None);
        assert_eq!(decide_artist("John Smith", &[], &[vec![], vec![]]).0, None);
        // An album credited to someone else says nothing about this name
        let other = vec![vec![(Mbid::parse(A2).unwrap(), "Someone".to_string())]];
        assert_eq!(decide_artist("John Smith", &other, &[]).0, None);
    }

    #[test]
    fn songs_decide_an_artist_without_a_matched_album() {
        let a1 = Mbid::parse(A1).unwrap();
        let a2 = Mbid::parse(A2).unwrap();
        let song = SongEvidence {
            title: "Taxi".into(),
            duration_ms: 200_000,
        };
        let answer = json!({"recordings": [
            {"title": "Taxi", "length": 201_500, "artist-credit": by("7 Dollar Taxi", A1)},
            {"title": "Taxi (Live)", "length": 260_000, "artist-credit": by("7 Dollar Taxi", A2)},
            {"title": "Taxi", "length": 230_000, "artist-credit": by("7 Dollar Taxi", A2)},
            {"title": "Taxi", "length": 200_000, "artist-credit": by("Someone", A2)},
        ]});
        let found = recording_artists("7 Dollar Taxi", &song, &answer);
        assert_eq!(found, vec![a1]);
        assert_eq!(
            decide_artist("7 Dollar Taxi", &[], &[found.clone(), vec![]]).0,
            Some(a1)
        );
        // Two songs pointing at two artists of that name: not sure
        assert_eq!(decide_artist("7 Dollar Taxi", &[], &[found, vec![a2]]).0, None);
    }

    #[test]
    fn queries_escape_and_bound_the_length() {
        let q = recording_query(
            "AC/DC",
            &SongEvidence {
                title: "T.N.T.".into(),
                duration_ms: 1000,
            },
        );
        assert_eq!(
            q,
            "recording:\"T.N.T.\" AND artist:\"AC\\/DC\" AND dur:[0 TO 4000]"
        );
        assert_eq!(
            album_query(&album("Who Made Who? (Deluxe)", "AC/DC", 9)),
            "release:\"Who Made Who\\?\" AND artist:\"AC\\/DC\"",
            "the search asks for the title without its edition"
        );
    }

    fn track(file: &str, title: &str, artist: &str, album: &str) -> pm_model::Track {
        pm_model::Track {
            id: None,
            title: title.into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: artist.into(),
                mbid: None,
            }],
            album: Some(pm_model::Album {
                id: None,
                title: album.into(),
                album_artist: Some(artist.into()),
                release_mbid: None,
                release_group_mbid: None,
                year: None,
                upc: None,
                total_discs: None,
            }),
            track_no: Some(1),
            disc_no: Some(1),
            duration_ms: Some(200_000),
            file: pm_model::AudioFile {
                path: file.into(),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(200_000),
            },
            recording_mbid: None,
            isrc: None,
            acoustid: None,
            canonical: None,
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        }
    }

    fn unsure(size: i64, checked_at: i64) -> MatchRow {
        MatchRow {
            mbid: None,
            source: MatchSource::Lookup,
            evidence: String::new(),
            credits: Vec::new(),
            size,
            checked_at,
        }
    }

    #[test]
    fn unsure_answers_are_asked_again_when_the_library_has_more_or_a_month_on() {
        let lib = Library::open_in_memory().unwrap();
        lib.upsert_track(&track("/m/1.flac", "One", "Band", "First"))
            .unwrap();
        let now = 1_000_000_000;
        let plan = lib.match_plan(now).unwrap();
        assert_eq!(plan.albums.len(), 1);
        assert!(plan.artists.is_empty(), "the artist waits for its album");
        lib.save_match("album", &plan.albums[0].key, &unsure(1, now))
            .unwrap();
        let plan = lib.match_plan(now).unwrap();
        assert!(plan.albums.is_empty());
        assert_eq!(plan.artists.len(), 1);
        lib.save_match("artist", "band", &unsure(1, now)).unwrap();
        assert_eq!(lib.match_plan(now).unwrap(), MatchPlan::default());
        // A month on, both are asked again
        let later = lib.match_plan(now + RETRY_UNMATCHED_SECS).unwrap();
        assert_eq!(later.albums.len(), 1);
        // A second album: the artist is asked again once that album is answered
        lib.upsert_track(&track("/m/2.flac", "Two", "Band", "Second"))
            .unwrap();
        let plan = lib.match_plan(now).unwrap();
        assert_eq!(plan.albums.len(), 1);
        lib.save_match("album", &plan.albums[0].key, &unsure(1, now))
            .unwrap();
        assert_eq!(lib.match_plan(now).unwrap().artists.len(), 1);
    }

    #[test]
    fn a_match_survives_a_rescan_and_tags_win() {
        let lib = Library::open_in_memory().unwrap();
        lib.upsert_track(&track("/m/1.flac", "One", "Band", "First"))
            .unwrap();
        let found = Mbid::parse(A1).unwrap();
        lib.save_match(
            "artist",
            "band",
            &MatchRow {
                mbid: Some(found),
                ..unsure(1, 0)
            },
        )
        .unwrap();
        let id = lib.list_artists().unwrap()[0].id;
        assert_eq!(
            lib.artist_match(id).unwrap(),
            Some(MbMatch {
                mbid: found,
                source: MatchSource::Lookup
            })
        );
        // The file goes and comes back (a new artist row): the answer is kept by name
        lib.remove_folder(std::path::Path::new("/m")).unwrap();
        assert!(lib.list_artists().unwrap().is_empty());
        lib.upsert_track(&track("/m/1.flac", "One", "The Band", "First"))
            .unwrap();
        let id = lib.list_artists().unwrap()[0].id;
        assert_eq!(lib.artist_match(id).unwrap().map(|m| m.mbid), Some(found));
        // An id in the tags wins over the lookup
        let mut tagged = track("/m/3.flac", "Three", "Band", "Third");
        tagged.artists[0].mbid = Some(Mbid::parse(A2).unwrap());
        lib.upsert_track(&tagged).unwrap();
        let tagged_id = lib
            .list_artists()
            .unwrap()
            .into_iter()
            .find(|a| a.mbid.is_some())
            .unwrap()
            .id;
        assert_eq!(
            lib.artist_match(tagged_id).unwrap(),
            Some(MbMatch {
                mbid: Mbid::parse(A2).unwrap(),
                source: MatchSource::Tags
            })
        );
    }

    #[test]
    fn two_editions_and_two_spellings_are_asked_once_each_pass() {
        let lib = Library::open_in_memory().unwrap();
        lib.upsert_track(&track("/m/1.flac", "One", "The Band", "Hits"))
            .unwrap();
        // The deluxe edition: two songs, its album artist spelled "band"
        for (file, title) in [("/m/2.flac", "One"), ("/m/3.flac", "Two")] {
            let mut deluxe = track(file, title, "Band", "Hits");
            deluxe.album.as_mut().unwrap().album_artist = Some("band".into());
            lib.upsert_track(&deluxe).unwrap();
        }
        let now = now_unix();
        let plan = lib.match_plan(now).unwrap();
        // "Hits" with one song and "Hits" with two are two questions
        assert_eq!(plan.albums.len(), 2, "{plan:?}");
        for t in &plan.albums {
            lib.save_match("album", &t.key, &unsure(t.album.tracks as i64, now))
                .unwrap();
        }
        let plan = lib.match_plan(now).unwrap();
        assert!(plan.albums.is_empty(), "{plan:?}");
        // "The Band" and "Band" are one artist question, with both albums
        assert_eq!(plan.artists.len(), 1, "{plan:?}");
        let t = &plan.artists[0];
        assert_eq!(t.albums.len(), 2);
        lib.save_match("artist", &t.key, &unsure(t.albums.len() as i64, now))
            .unwrap();
        assert_eq!(lib.match_plan(now).unwrap(), MatchPlan::default());
        let c = lib.match_counts().unwrap();
        assert_eq!(
            (c.albums.unmatched, c.artists.unmatched, c.artists.pending),
            (2, 2, 0),
            "{c:?}"
        );
    }

    #[test]
    fn backfill_matches_from_identify_populates_missing_album_and_artist_mbids() {
        let lib = Library::open_in_memory().unwrap();
        let mut t = track("/m/identified.flac", "Song One", "The Band", "Debut");
        let rec_mbid = "33333333-3333-3333-3333-333333333333";
        t.recording_mbid = Some(Mbid::parse(rec_mbid).unwrap());
        let tid = lib.upsert_track(&t).unwrap().0;
        let tracks = lib.list_tracks(None, 10).unwrap();
        let album_id = tracks[0].album.as_ref().unwrap().id.unwrap();
        let artist_id = tracks[0].artists[0].id.unwrap();
        // Simulate identify_state + identify_mb_cache populated by identification
        let rel_mbid = "44444444-4444-4444-4444-444444444444";
        let rg_mbid = "55555555-5555-5555-5555-555555555555";
        let ar_mbid = "66666666-6666-6666-6666-666666666666";
        lib.lock()
            .execute(
                "INSERT INTO identify_state(track_id, state, checked_at, release_mbid) VALUES (?1, 'identified', 100, ?2)",
                params![tid, rel_mbid],
            )
            .unwrap();
        let cached = serde_json::json!({
            "id": rel_mbid,
            "title": "Debut",
            "release-group": {"id": rg_mbid, "title": "Debut"},
            "artist-credit": [{"name": "The Band", "artist": {"id": ar_mbid, "name": "The Band"}}],
            "media": []
        });
        lib.save_identify_mb(
            &format!("https://musicbrainz.org/ws/2/release/{rel_mbid}?inc=recordings"),
            Some(&cached.to_string()),
        )
        .unwrap();

        let saved = lib.backfill_matches_from_identify(200).unwrap();
        assert_eq!(saved, 2);
        assert_eq!(
            lib.album_match(album_id).unwrap().unwrap().mbid.to_string(),
            rg_mbid
        );
        assert_eq!(
            lib.artist_match(artist_id).unwrap().unwrap().mbid.to_string(),
            ar_mbid
        );
    }

    /// A song without an ID in its tags, named by its audio: what the fingerprint lookup said of
    /// that recording names its album and artist. One it was only suggested for names nothing.
    #[test]
    fn backfill_reads_the_fingerprint_of_songs_only_identification_knows() {
        let rec = "33333333-3333-4333-8333-333333333333";
        let (rg, ar) = (
            "55555555-5555-4555-8555-555555555555",
            "66666666-6666-4666-8666-666666666666",
        );
        for (confidence, named) in [
            (pm_model::Confidence::Fingerprint { score: 0.95 }, true),
            (pm_model::Confidence::Fuzzy { score: 0.95 }, false),
        ] {
            let lib = Library::open_in_memory().unwrap();
            let mut t = track("/m/heard.flac", "Song One", "The Band", "Debut");
            t.canonical = Some((
                pm_model::MusicUri::Recording {
                    mbid: Mbid::parse(rec).unwrap(),
                },
                confidence,
            ));
            lib.upsert_track(&t).unwrap();
            let lookup = serde_json::json!({"status": "ok", "results": [{"id": "fp", "score": 0.99, "recordings": [{
                "id": rec, "title": "Song One",
                "artists": [{"id": ar, "name": "The Band"}],
                "releasegroups": [{"id": rg, "title": "Debut"}],
            }]}]});
            lib.lock()
                .execute_batch(&format!(
                    "INSERT INTO identify_file_keys(path, size, mtime, file_key) VALUES ('/m/heard.flac', 1, 0, 'k');
                     INSERT INTO fingerprints(file_key, duration_secs, fingerprint, lookup_json, looked_up_at)
                     VALUES ('k', 200, 'fp', '{lookup}', 100);"
                ))
                .unwrap();
            lib.backfill_matches_from_identify(200).unwrap();
            let t = lib.list_tracks(None, 10).unwrap().remove(0);
            let album = lib.album_match(t.album.unwrap().id.unwrap()).unwrap();
            let artist = lib.artist_match(t.artists[0].id.unwrap()).unwrap();
            let found = [album, artist].map(|m| m.map(|m| m.mbid.to_string()));
            let want = [rg, ar].map(|id| named.then(|| id.to_string()));
            assert_eq!(found, want);
        }
    }

    #[test]
    fn backfill_and_save_matches_20k_lock_hold_benchmark() {
        let lib = Library::open_in_memory().unwrap();
        {
            let mut conn = lib.lock();
            let tx = conn.transaction().unwrap();
            for i in 0..1_835i64 {
                tx.execute(
                    "INSERT INTO artists(id, name, mbid) VALUES (?1, ?2, NULL)",
                    params![i + 1, format!("Bench Artist {i}")],
                )
                .unwrap();
            }
            for a in 0..1_300i64 {
                let ar_name = format!("Bench Artist {}", a % 1_835);
                tx.execute(
                    "INSERT INTO albums(id, title, album_artist) VALUES (?1, ?2, ?3)",
                    params![a + 1, format!("Bench Album {a}"), ar_name],
                )
                .unwrap();
            }
            let fp_json = serde_json::json!({
                "status": "ok",
                "results": [{
                    "id": "fp-res",
                    "score": 0.99,
                    "recordings": [{
                        "id": "99990000-0000-4000-8000-000000000001",
                        "title": "Song",
                        "artists": [{"id": "88880000-0000-4000-8000-000000000001", "name": "Bench Artist 0"}],
                        "releasegroups": [{"id": "77770000-0000-4000-8000-000000000001", "title": "Bench Album 0"}]
                    }]
                }]
            })
            .to_string();
            for i in 0..20_000i64 {
                let tid = i + 1;
                let aid = (i % 1_300) + 1;
                let arid = (i % 1_835) + 1;
                let rec = format!("99990000-0000-4000-8000-{:012}", i + 1);
                let path = format!("/music/bench/{i}.flac");
                let fkey = format!("fk:{i}");
                tx.execute(
                    "INSERT INTO tracks(id, title, album_id, track_no, disc_no, duration_ms, recording_mbid)
                     VALUES (?1, ?2, ?3, 1, 1, 180000, ?4)",
                    params![tid, format!("Bench Song {i}"), aid, rec],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO track_artists(track_id, artist_id, position) VALUES (?1, ?2, 0)",
                    params![tid, arid],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO files(track_id, path, size_bytes, mtime_unix, container, sample_kind, rate_hz, bits, channels, duration_ms, missing)
                     VALUES (?1, ?2, 1000, 10, 'flac', 'pcm', 44100, 16, 2, 180000, 0)",
                    params![tid, path],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO identify_file_keys(path, size, mtime, file_key) VALUES (?1, 1000, 10, ?2)",
                    params![path, fkey],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO fingerprints(file_key, duration_secs, fingerprint, lookup_json, looked_up_at) VALUES (?1, 180, 'fp', ?2, 100)",
                    params![fkey, fp_json],
                )
                .unwrap();
            }
            for a in 0..200i64 {
                let rel = format!("aaaa0000-0000-4000-8000-{a:012}");
                let rg = format!("bbbb0000-0000-4000-8000-{a:012}");
                let ar = format!("cccc0000-0000-4000-8000-{a:012}");
                let body = serde_json::json!({
                    "id": rel,
                    "title": format!("Bench Album {a}"),
                    "release-group": {"id": rg, "title": format!("Bench Album {a}")},
                    "artist-credit": [{"name": format!("Bench Artist {a}"), "artist": {"id": ar, "name": format!("Bench Artist {a}")}}],
                    "media": []
                })
                .to_string();
                tx.execute(
                    "INSERT INTO identify_state(track_id, state, checked_at, release_mbid) VALUES (?1, 'identified', 100, ?2)",
                    params![a + 1, rel],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO identify_mb_cache(key, body, fetched_at) VALUES (?1, ?2, 100)",
                    params![format!("https://musicbrainz.org/ws/2/release/{rel}"), body],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        let lib_lock = crate::LibraryLock::new(lib);
        let t_read = std::time::Instant::now();
        let inputs = {
            let l = lib_lock.lock().unwrap();
            l.read_backfill_inputs().unwrap()
        };
        let read_lock_dur = t_read.elapsed();

        let t_parse = std::time::Instant::now();
        let pending = Library::compute_backfill_rows(inputs, 200);
        let parse_off_lock_dur = t_parse.elapsed();

        let mut max_write_batch_dur = std::time::Duration::ZERO;
        let mut saved = 0usize;
        for chunk in pending.chunks(200) {
            let t_w = std::time::Instant::now();
            saved += lib_lock.lock().unwrap().save_matches_batch(chunk).unwrap();
            max_write_batch_dur = max_write_batch_dur.max(t_w.elapsed());
        }
        assert!(saved > 0);

        let single_rel = serde_json::json!({
            "id": "dddd0000-0000-4000-8000-000000000001",
            "title": "Bench Album 500",
            "release-group": {"id": "eeee0000-0000-4000-8000-000000000500", "title": "Bench Album 500"},
            "artist-credit": [{"name": "Bench Artist 500", "artist": {"id": "ffff0000-0000-4000-8000-000000000500", "name": "Bench Artist 500"}}],
            "media": []
        });
        let t_rel = std::time::Instant::now();
        let rel_saved = lib_lock
            .lock()
            .unwrap()
            .save_matches_from_identify_release(&[501], &single_rel, 200)
            .unwrap();
        let single_release_dur = t_rel.elapsed();
        assert_eq!(rel_saved, 2);

        let longest_lock = read_lock_dur.max(max_write_batch_dur).max(single_release_dur);
        eprintln!(
            "20k+1.3k lock bench: read_lock={read_lock_dur:?} parse_off_lock={parse_off_lock_dur:?} max_write_batch={max_write_batch_dur:?} single_release={single_release_dur:?} longest_lock={longest_lock:?}"
        );
    }
}
