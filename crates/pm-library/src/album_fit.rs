//! The folder as an album (identify ladder, step 2): a folder whose files say they are one album
//! by one artist is looked up as a MusicBrainz release, once for the whole folder, and each file
//! is matched to the release's track at its disc and track number when the length (±3 s) and the
//! title agree. A folder that fits a release well is identified in one search and one lookup;
//! what doesn't fit (a bonus track, a compilation folder, a file whose length is off) is left for
//! the fingerprint.
//!
//! Pure: the answers are MusicBrainz ws/2 JSON (`release` search, and a `release/{id}` lookup
//! with `inc=recordings+artist-credits`).

use crate::matching::{bare_title, lucene_escape, plain_name, plain_title, LENGTH_SLACK_MS};
use pm_model::Mbid;
use serde_json::Value;

/// One file of a folder, as its tags and the decoder describe it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct FolderFile {
    pub track: i64,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub disc_no: Option<u32>,
    pub track_no: Option<u32>,
    pub duration_ms: Option<u64>,
    /// A release id from the tags (the album's, without a recording id).
    pub release: Option<Mbid>,
}

/// What a folder says it is: one album by one artist.
#[derive(Debug, Clone, PartialEq)]
pub struct FolderAlbum {
    pub title: String,
    pub artist: String,
    /// A release the tags name: looked up at once, no search.
    pub release: Option<Mbid>,
}

/// The album a folder is, when its files agree: all name the same album, and one album artist
/// (or, without one, one track artist). A folder of songs from several albums, or of several
/// artists with no album artist (a mix, a "Singles" folder), is no album: its files go to the
/// fingerprint.
pub fn folder_album(files: &[FolderFile]) -> Option<FolderAlbum> {
    let first = files.first()?;
    let title = first.album.as_deref().map(str::trim).filter(|t| !t.is_empty())?;
    if files
        .iter()
        .any(|f| f.album.as_deref().map(plain_title) != Some(plain_title(title)))
    {
        return None;
    }
    let one = |name: &dyn Fn(&FolderFile) -> Option<&str>| -> Option<String> {
        let n = name(first).map(str::trim).filter(|n| !n.is_empty())?;
        files
            .iter()
            .all(|f| name(f).map(plain_name) == Some(plain_name(n)))
            .then(|| n.to_string())
    };
    let artist = one(&|f| f.album_artist.as_deref()).or_else(|| {
        // Without an album artist, the files' artist must be one and the same
        files
            .iter()
            .all(|f| f.album_artist.is_none())
            .then(|| one(&|f| Some(f.artist.as_str())))
            .flatten()
    })?;
    let release = files.iter().find_map(|f| f.release);
    let release = release.filter(|r| files.iter().all(|f| f.release.is_none_or(|x| x == *r)));
    Some(FolderAlbum {
        title: title.to_string(),
        artist,
        release,
    })
}

/// The release search for a folder: its album without the edition, by its artist.
pub fn release_query(a: &FolderAlbum) -> String {
    format!(
        "release:\"{}\" AND artist:\"{}\"",
        lucene_escape(&bare_title(&a.title)),
        lucene_escape(&a.artist)
    )
}

/// Releases from a search answer worth a lookup, best first: the album's title and artist, with
/// as many tracks as the folder has files first, then the nearest counts. At most `max`.
pub fn release_candidates(a: &FolderAlbum, files: usize, answer: &Value, max: usize) -> Vec<Mbid> {
    release_candidates_ranked(a, files, answer, max)
        .into_iter()
        .map(|(id, _)| id)
        .collect()
}

/// [`release_candidates`] with how far each one's track count is from the folder's.
pub fn release_candidates_ranked(
    a: &FolderAlbum,
    files: usize,
    answer: &Value,
    max: usize,
) -> Vec<(Mbid, u64)> {
    let title = plain_title(&a.title);
    let artist = plain_name(&a.artist);
    let mut found: Vec<(u64, u8, i64, Mbid)> = Vec::new();
    for r in answer["releases"].as_array().into_iter().flatten() {
        let Some(id) = r["id"].as_str().and_then(|s| Mbid::parse(s).ok()) else {
            continue;
        };
        // Named like the album, its qualifiers too ("1989 (Taylor's Version)" is not "1989")
        if plain_title(r["title"].as_str().unwrap_or_default()) != title
            || qualifiers(r["title"].as_str().unwrap_or_default()) != qualifiers(&a.title)
        {
            continue;
        }
        let credit: String = r["artist-credit"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| {
                format!(
                    "{}{}",
                    c["name"].as_str().unwrap_or_default(),
                    c["joinphrase"].as_str().unwrap_or_default()
                )
            })
            .collect();
        let names_one = r["artist-credit"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|c| plain_name(c["name"].as_str().unwrap_or_default()) == artist);
        if plain_name(&credit) != artist && !names_one {
            continue;
        }
        let count = r["track-count"].as_u64().unwrap_or_else(|| {
            r["media"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| m["track-count"].as_u64())
                .sum()
        });
        let off = count.abs_diff(files as u64);
        // Of the kind the folder says it is first, then unknown kinds, then other kinds
        let kind = match ReleaseType::of(r).fits(a) {
            Some(true) => 0,
            None => 1,
            Some(false) => 2,
        };
        found.push((off, kind, -r["score"].as_i64().unwrap_or(0), id));
    }
    // Nearest track count, then the kind, then MusicBrainz's score, then its order (a stable sort)
    found.sort_by_key(|(off, kind, score, _)| (*off, *kind, *score));
    let mut out: Vec<(Mbid, u64)> = Vec::new();
    for (off, _, _, id) in found {
        if !out.iter().any(|(x, _)| *x == id) {
            out.push((id, off));
        }
    }
    out.truncate(max);
    out
}

/// What identification reads of a MusicBrainz answer, for keeping it small: of a release lookup
/// its id, title, release group (its types) and tracklist; of a release search each release's
/// id, score, title, track count, artist credit and release-group types; any other answer whole.
pub fn compact_answer(v: &Value) -> Value {
    let pick = |v: &Value, keys: &[&str]| -> Value {
        let mut out = serde_json::Map::new();
        for k in keys {
            if let Some(x) = v.get(*k).filter(|x| !x.is_null()) {
                out.insert((*k).to_string(), x.clone());
            }
        }
        Value::Object(out)
    };
    let group = |v: &Value| {
        pick(
            &v["release-group"],
            &["id", "title", "primary-type", "secondary-types"],
        )
    };
    let credits = |v: &Value| -> Option<Value> {
        let list = v["artist-credit"].as_array()?;
        let out: Vec<Value> = list
            .iter()
            .map(|c| {
                let mut x = pick(c, &["name", "joinphrase"]);
                if c["artist"].is_object() {
                    x["artist"] = pick(&c["artist"], &["id", "name"]);
                }
                x
            })
            .collect();
        Some(Value::Array(out))
    };
    if v.get("media").is_some() {
        let media: Vec<Value> = v["media"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| {
                let tracks: Vec<Value> = m["tracks"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|t| {
                        let mut x = pick(t, &["position", "number", "title", "length"]);
                        x["recording"] = pick(&t["recording"], &["id", "title", "length", "disambiguation"]);
                        x
                    })
                    .collect();
                let mut x = pick(m, &["position", "track-count"]);
                x["tracks"] = Value::Array(tracks);
                x
            })
            .collect();
        let mut out = pick(v, &["id", "title"]);
        if let Some(c) = credits(v) {
            out["artist-credit"] = c;
        }
        out["release-group"] = group(v);
        out["media"] = Value::Array(media);
        return out;
    }
    if let Some(list) = v.get("releases").and_then(Value::as_array) {
        let releases: Vec<Value> = list
            .iter()
            .map(|r| {
                let mut x = pick(r, &["id", "score", "title", "track-count"]);
                if let Some(m) = r["media"].as_array() {
                    x["media"] = Value::Array(m.iter().map(|m| pick(m, &["track-count"])).collect());
                }
                if let Some(c) = credits(r) {
                    x["artist-credit"] = c;
                }
                x["release-group"] = group(r);
                x
            })
            .collect();
        return serde_json::json!({ "releases": releases });
    }
    v.clone()
}

/// One track of a release.
#[derive(Debug, Clone, PartialEq)]
struct ReleaseTrack {
    disc: u32,
    position: u32,
    title: String,
    length_ms: Option<u64>,
    recording: Mbid,
    /// MusicBrainz's disambiguation of the recording ("re-recording", "live, 1986…").
    disambiguation: Option<String>,
}

fn release_tracks(release: &Value) -> Vec<ReleaseTrack> {
    let mut out = Vec::new();
    for m in release["media"].as_array().into_iter().flatten() {
        let disc = m["position"].as_u64().unwrap_or(1).max(1) as u32;
        for t in m["tracks"].as_array().into_iter().flatten() {
            let Some(recording) = t["recording"]["id"].as_str().and_then(|s| Mbid::parse(s).ok()) else {
                continue;
            };
            let Some(position) = t["position"].as_u64() else {
                continue;
            };
            out.push(ReleaseTrack {
                disc,
                position: position as u32,
                title: t["title"]
                    .as_str()
                    .or(t["recording"]["title"].as_str())
                    .unwrap_or_default()
                    .to_string(),
                length_ms: t["length"].as_u64().or(t["recording"]["length"].as_u64()),
                recording,
                disambiguation: t["recording"]["disambiguation"]
                    .as_str()
                    .filter(|d| !d.is_empty())
                    .map(str::to_string),
            });
        }
    }
    out
}

/// Whether a file's title and a track's name the same song: equal once plain, or one is the
/// other with a few words more ("Song" and "Song (Live)" are plain-equal already). An empty
/// title on the file says nothing either way.
pub fn titles_agree(file: &str, track: &str) -> bool {
    let (a, b) = (plain_title(file), plain_title(track));
    if a.is_empty() {
        return true;
    }
    if a == b {
        return true;
    }
    let (short, long) = if a.len() <= b.len() { (&a, &b) } else { (&b, &a) };
    !short.is_empty() && long.starts_with(short.as_str()) && short.len() * 10 >= long.len() * 6
}

fn lengths_agree(file: Option<u64>, track: Option<u64>) -> bool {
    match (file, track) {
        (Some(a), Some(b)) => a.abs_diff(b) <= LENGTH_SLACK_MS,
        _ => false,
    }
}

/// A file matched to a release's track.
#[derive(Debug, Clone, PartialEq)]
pub struct Matched {
    pub track: i64,
    pub recording: Mbid,
    /// The track's title on the release.
    pub title: String,
}

/// A release's kind, from its release group in MusicBrainz (never guessed from a track count or
/// a title): the primary type (Album, Single, EP, Broadcast, Other) and secondary types
/// (Compilation, Live, Remix, Soundtrack, …). No primary type: unknown.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ReleaseType {
    pub primary: Option<String>,
    pub secondary: Vec<String>,
}

impl ReleaseType {
    /// The types of a release lookup (`inc=release-groups`) or a release in a search answer.
    pub fn of(release: &Value) -> Self {
        let g = &release["release-group"];
        Self {
            primary: g["primary-type"]
                .as_str()
                .filter(|t| !t.is_empty())
                .map(str::to_string),
            secondary: g["secondary-types"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| t.as_str().map(str::to_string))
                .collect(),
        }
    }

    /// Whether this kind of release is what the folder says it is: `None` when MusicBrainz gives
    /// no type. A compilation, live, remix, DJ-mix, mixtape or demo release fits only a folder
    /// that says so (Various Artists, "Live …" in its album name); Album, Single, EP and the
    /// other kinds fit any folder (a folder named like a single and as long as it is that single).
    pub fn fits(&self, folder: &FolderAlbum) -> Option<bool> {
        self.primary.as_ref()?;
        let various = plain_name(&folder.artist) == "various artists";
        let marks = marks_in(&folder.title);
        Some(self.secondary.iter().all(|t| match t.to_lowercase().as_str() {
            "compilation" => various,
            "live" => marks.contains(&"live"),
            "remix" | "dj-mix" => marks.contains(&"remix") || marks.contains(&"mix"),
            "demo" => marks.contains(&"demo"),
            "mixtape/street" => false,
            _ => true,
        }))
    }
}

/// How a folder fits a release.
#[derive(Debug, Clone, PartialEq)]
pub struct AlbumFit {
    pub release: Mbid,
    pub release_title: Option<String>,
    pub matched: Vec<Matched>,
    /// How well the folder and the release cover each other (0–1): matched files over the
    /// larger of the folder and the release's discs the folder holds.
    pub fit: f32,
    /// Files the editions that fit as well as this one name different recordings for.
    pub conflicts: Vec<EditionConflict>,
    /// How many editions the folder may still be (1: the release is known; more: only the
    /// recordings are, and the release stays open).
    pub editions: usize,
    /// The release's kind ([`ReleaseType`]).
    pub release_type: ReleaseType,
}

impl AlbumFit {
    /// The confidence a match from this fit carries: 0.95 for a folder that is the release, less
    /// as files are missing or extra; never above a fingerprint's sure answer.
    pub fn score(&self) -> f32 {
        0.75 + 0.2 * self.fit
    }
}

/// One recording an edition puts at a file's place, when equal editions disagree.
#[derive(Debug, Clone, PartialEq)]
pub struct EditionOption {
    pub recording: Mbid,
    pub release: Mbid,
    pub release_title: Option<String>,
    pub title: String,
}

/// A file equally fitting editions name different recordings for: the owner chooses.
#[derive(Debug, Clone, PartialEq)]
pub struct EditionConflict {
    pub track: i64,
    pub options: Vec<EditionOption>,
}

/// The folder's release among several fits (best first as MusicBrainz ranked them): the best fit
/// wins, as before. When other editions fit exactly as well, a file whose recording they all
/// agree on keeps it (whichever edition the folder is); a file they name different recordings
/// for becomes an [`EditionConflict`] (the release's kind never decides between recordings); a
/// file only some of them place is left for the fingerprint. The release is said only when one
/// tied edition is of the kind the folder says it is and every tied edition's kind is known
/// ([`ReleaseType::fits`]); otherwise `editions` counts them and the release stays open.
pub fn settle_editions(fits: Vec<AlbumFit>, folder: &FolderAlbum) -> Option<AlbumFit> {
    let best = fits.iter().map(|f| f.fit).fold(f32::MIN, f32::max);
    let equal: Vec<AlbumFit> = fits.into_iter().filter(|f| (f.fit - best).abs() < 1e-6).collect();
    let mut base = equal.first()?.clone();
    if equal.len() == 1 {
        return Some(base);
    }
    let kinds: Option<Vec<bool>> = equal.iter().map(|f| f.release_type.fits(folder)).collect();
    let typed_one = kinds
        .filter(|k| k.iter().filter(|x| **x).count() == 1)
        .and_then(|k| k.iter().position(|x| *x));
    let mut order: Vec<i64> = Vec::new();
    for m in equal.iter().flat_map(|f| f.matched.iter()) {
        if !order.contains(&m.track) {
            order.push(m.track);
        }
    }
    let (mut matched, mut conflicts) = (Vec::new(), Vec::new());
    for track in order {
        let hits: Vec<(&AlbumFit, &Matched)> = equal
            .iter()
            .filter_map(|f| f.matched.iter().find(|m| m.track == track).map(|m| (f, m)))
            .collect();
        if hits.len() < equal.len() {
            continue;
        }
        let mut options: Vec<EditionOption> = Vec::new();
        for (f, m) in &hits {
            if !options.iter().any(|o| o.recording == m.recording) {
                options.push(EditionOption {
                    recording: m.recording,
                    release: f.release,
                    release_title: f.release_title.clone(),
                    title: m.title.clone(),
                });
            }
        }
        if options.len() == 1 {
            matched.push(hits[0].1.clone());
        } else {
            conflicts.push(EditionConflict { track, options });
        }
    }
    let editions = match typed_one {
        Some(k) => {
            // Its release, with the recordings every tied edition agrees on
            let one = &equal[k];
            base.release = one.release;
            base.release_title = one.release_title.clone();
            base.release_type = one.release_type.clone();
            1
        }
        None => equal.len(),
    };
    base.matched = matched;
    base.conflicts = conflicts;
    base.editions = editions;
    Some(base)
}

/// Words that make a track another recording of a song (a live take, a remix, an edit, a mono
/// mix…), from what a title adds in brackets or after " - " ("Song (Live at Wembley)",
/// "Song - Radio Edit"); words of the name itself ("Live Forever") are not counted, nor a remaster
/// or an "Original Mix". Sorted, each once.
pub fn version_marks(title: &str) -> Vec<&'static str> {
    marks_in(&decoration(title))
}

const VERSION_WORDS: &[(&str, &str)] = &[
    ("live", "live"),
    ("remix", "remix"),
    ("remixed", "remix"),
    ("rmx", "remix"),
    ("mix", "mix"),
    ("edit", "edit"),
    ("acoustic", "acoustic"),
    ("demo", "demo"),
    ("instrumental", "instrumental"),
    ("unplugged", "unplugged"),
    ("karaoke", "karaoke"),
    ("acapella", "acapella"),
    ("cappella", "acapella"),
    ("mono", "mono"),
    ("extended", "extended"),
    ("rehearsal", "rehearsal"),
];

/// What a title adds to the name: the text in brackets and after the first " - ".
fn decoration(title: &str) -> String {
    let mut out = String::new();
    let mut depth = 0u32;
    for c in title.chars() {
        match c {
            '(' | '[' => {
                depth += 1;
                out.push(' ');
            }
            ')' | ']' => depth = depth.saturating_sub(1),
            c if depth > 0 => out.push(c),
            _ => {}
        }
    }
    if let Some((_, rest)) = title.split_once(" - ") {
        out.push(' ');
        out.push_str(rest);
    }
    out
}

pub(crate) fn marks_in(text: &str) -> Vec<&'static str> {
    let lower = text.to_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let original = words.contains(&"original");
    let mut out: Vec<&'static str> = words
        .iter()
        .filter_map(|w| VERSION_WORDS.iter().find(|(word, _)| word == w).map(|(_, m)| *m))
        .filter(|m| !(original && *m == "mix"))
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

/// Whether a file and a track are the same version ([`same_version`], with the file's album as
/// context). The release's own name says nothing: "Live Forever" is no live album.
#[cfg(test)]
pub(crate) fn versions_agree(
    file: &str,
    file_album: Option<&str>,
    track: &str,
    _release_title: Option<&str>,
) -> bool {
    same_version(file, file_album, track, None, &[], &[])
}

/// Words a title's qualifier may hold and still name the same recording: a remaster, a year, an
/// album, single or LP version, an original mix, an edition of the album, a bonus track (the
/// qualifier also passes when it only names a featured artist). Anything else (live, remix, an
/// edit, mono or stereo, explicit, a re-recording, "Taylor's Version", an alternate take, any word
/// not listed) names another version, which must then be the same on both sides.
const NEUTRAL_WORDS: &[&str] = &[
    "remaster",
    "remastered",
    "remasters",
    "remastering",
    "mastered",
    "digital",
    "digitally",
    "version",
    "album",
    "single",
    "lp",
    "original",
    "mix",
    "deluxe",
    "edition",
    "expanded",
    "anniversary",
    "bonus",
    "track",
    "main",
    "the",
    "a",
];

fn neutral(words: &[&str]) -> bool {
    if words.is_empty() {
        return true;
    }
    let year = |w: &str| {
        w.len() == 4 && w.chars().all(|c| c.is_ascii_digit()) && (w.starts_with("19") || w.starts_with("20"))
    };
    let ordinal = |w: &str| {
        let d: String = w.chars().take_while(|c| c.is_ascii_digit()).collect();
        !d.is_empty() && ["st", "nd", "rd", "th"].contains(&&w[d.len()..])
    };
    let has = |x: &str| words.contains(&x);
    words
        .iter()
        .all(|w| NEUTRAL_WORDS.contains(w) || year(w) || ordinal(w))
        && (!has("mix") || has("original"))
        && (!has("version")
            || [
                "album",
                "single",
                "lp",
                "original",
                "main",
                "remaster",
                "remastered",
            ]
            .iter()
            .any(|x| has(x)))
}

/// Whether a qualifier only names a featured artist: "feat. Carol" always; "with Carol" only
/// when Carol is credited (`credits`: the file's artists, the candidate's credit), since
/// "(With Strings)" or "(with Orchestra)" name a version.
fn featuring(part: &str, credits: &[&str]) -> bool {
    let lower = part.to_lowercase();
    let mut words = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty());
    match words.next() {
        Some("feat" | "ft" | "featuring") => true,
        Some("with") => {
            let rest = plain_name(&words.collect::<Vec<_>>().join(" "));
            !rest.is_empty()
                && credits.iter().any(|c| {
                    let c = plain_name(c);
                    c == rest || format!(" {c} ").contains(&format!(" {rest} "))
                })
        }
        _ => false,
    }
}

/// A qualifier as compared: its words, lower case, without filler ("at", "the"…), sorted.
fn normal_words(part: &str) -> Vec<String> {
    const FILLER: &[&str] = &["at", "the", "a", "an", "in", "on", "of", "and", "from"];
    let lower = part.to_lowercase();
    let mut words: Vec<String> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty() && !FILLER.contains(w))
        .map(str::to_string)
        .collect();
    words.sort();
    words.dedup();
    words
}

/// The bracketed and " - " parts of a title, as written.
fn title_parts(title: &str) -> Vec<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut depth = 0u32;
    let mut cur = String::new();
    let (head, tail) = match title.split_once(" - ") {
        Some((h, t)) => (h, Some(t)),
        None => (title, None),
    };
    for c in head.chars() {
        match c {
            '(' | '[' => {
                if depth == 0 {
                    cur.clear();
                }
                depth += 1;
            }
            ')' | ']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    parts.push(std::mem::take(&mut cur));
                }
            }
            c if depth > 0 => cur.push(c),
            _ => {}
        }
    }
    if let Some(t) = tail {
        // The tail, and what is in brackets in it, each a part
        let mut plain = String::new();
        let mut d = 0u32;
        let mut inner = String::new();
        for c in t.chars() {
            match c {
                '(' | '[' => {
                    d += 1;
                    inner.clear();
                }
                ')' | ']' => {
                    d = d.saturating_sub(1);
                    if d == 0 {
                        parts.push(std::mem::take(&mut inner));
                    }
                }
                c if d > 0 => inner.push(c),
                c => plain.push(c),
            }
        }
        parts.push(plain);
    }
    parts
}

/// What a title says about its version beyond the song's name: its qualifiers that are not
/// neutral (a remaster, a year, a featured artist, an album or single version…), each as its
/// sorted words. `Song (Live at Wembley) [Remastered]` is `["live wembley"]`;
/// `Song (2011 Remaster)` is `[]`.
pub fn qualifiers(title: &str) -> Vec<String> {
    qualifiers_credited(title, &[])
}

/// [`qualifiers`], with the artists credited on either side: "with" one of them names a featured
/// artist, not a version.
pub fn qualifiers_credited(title: &str, credits: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = title_parts(title)
        .iter()
        .filter(|p| !featuring(p, credits))
        .map(|p| normal_words(p))
        .filter(|w| {
            let words: Vec<&str> = w.iter().map(String::as_str).collect();
            !neutral(&words)
        })
        .map(|w| w.join(" "))
        .collect();
    out.sort();
    out.dedup();
    out
}

/// A disambiguation as a qualifier: `None` when empty or neutral ("2011 remaster").
pub fn disambiguation_qualifier(d: Option<&str>) -> Option<String> {
    let w = normal_words(d.unwrap_or_default());
    let words: Vec<&str> = w.iter().map(String::as_str).collect();
    (!neutral(&words)).then(|| w.join(" "))
}

/// Whether a candidate is the file's version of the song (fail-closed, owner review of PR #250):
/// every qualifier that isn't neutral, and the candidate's MusicBrainz disambiguation, must be on
/// both sides. The file's album's own qualifiers ("Album (Taylor's Version)", "Hits (Live)") and
/// `context` (what the release is, e.g. "live" for a release MusicBrainz types Live) may stand on
/// either side alone.
pub fn same_version(
    file: &str,
    file_album: Option<&str>,
    cand: &str,
    cand_disambiguation: Option<&str>,
    context: &[&str],
    credits: &[&str],
) -> bool {
    let mut ctx: Vec<String> = qualifiers(file_album.unwrap_or_default());
    ctx.extend(context.iter().map(|c| c.to_string()));
    let mut f: Vec<String> = qualifiers_credited(file, credits)
        .into_iter()
        .filter(|q| !ctx.contains(q))
        .collect();
    let mut c: Vec<String> = qualifiers_credited(cand, credits)
        .into_iter()
        .filter(|q| !ctx.contains(q))
        .collect();
    if let Some(d) = disambiguation_qualifier(cand_disambiguation).filter(|d| !ctx.contains(d)) {
        if !c.contains(&d) {
            c.push(d);
        }
    }
    f.sort();
    f.dedup();
    c.sort();
    c.dedup();
    f == c
}

/// Whether two release names are the same: equal once plain, and the same qualifiers that aren't
/// neutral ("Greatest Hits" is not "Greatest Hits (Re-Recorded)"; "Album (2011 Remaster)" is
/// "Album").
pub fn same_name(a: &str, b: &str) -> bool {
    let (pa, pb) = (plain_title(a), plain_title(b));
    !pa.is_empty() && pa == pb && qualifiers(a) == qualifiers(b)
}

/// A fit below this leaves the whole folder to the fingerprint.
pub const MIN_FIT: f32 = 0.6;

/// Match a folder's files to a release (`inc=recordings`): a file matches the track at its disc
/// and number (disc 1 without a disc tag) when the length is within ±3 s and the title agrees;
/// a file without a number matches the one track whose title and length agree. `None` when
/// fewer than [`MIN_FIT`] of the folder (or of the release's discs it holds) match, or when the
/// same track would match two files.
pub fn fit_release(files: &[FolderFile], release: &Value) -> Option<AlbumFit> {
    let id = release["id"].as_str().and_then(|s| Mbid::parse(s).ok())?;
    // A release MusicBrainz types as Live: its tracks may say "(live)" where the files don't
    let live = ReleaseType::of(release)
        .secondary
        .iter()
        .any(|t| t.eq_ignore_ascii_case("live"));
    let context: &[&str] = if live { &["live"] } else { &[] };
    let tracks = release_tracks(release);
    if tracks.is_empty() || files.is_empty() {
        return None;
    }
    let mut matched: Vec<Matched> = Vec::new();
    let mut used: Vec<(u32, u32)> = Vec::new();
    let mut discs: Vec<u32> = Vec::new();
    for f in files {
        let disc = f.disc_no.unwrap_or(1).max(1);
        let hit = match f.track_no {
            Some(n) => tracks.iter().find(|t| t.disc == disc && t.position == n),
            None => {
                let agree: Vec<&ReleaseTrack> = tracks
                    .iter()
                    .filter(|t| !f.title.trim().is_empty() && plain_title(&t.title) == plain_title(&f.title))
                    .filter(|t| lengths_agree(f.duration_ms, t.length_ms))
                    .collect();
                (agree.len() == 1).then(|| agree[0])
            }
        };
        let Some(t) = hit.filter(|t| {
            lengths_agree(f.duration_ms, t.length_ms)
                && titles_agree(&f.title, &t.title)
                && same_version(
                    &f.title,
                    f.album.as_deref(),
                    &t.title,
                    t.disambiguation.as_deref(),
                    context,
                    &[f.artist.as_str(), f.album_artist.as_deref().unwrap_or_default()],
                )
        }) else {
            continue;
        };
        if used.contains(&(t.disc, t.position)) {
            // Two files claim one track: a folder with duplicates is not this release
            return None;
        }
        used.push((t.disc, t.position));
        if !discs.contains(&t.disc) {
            discs.push(t.disc);
        }
        matched.push(Matched {
            track: f.track,
            recording: t.recording,
            title: t.title.clone(),
        });
    }
    let on_discs = tracks.iter().filter(|t| discs.contains(&t.disc)).count();
    let fit = matched.len() as f32 / files.len().max(on_discs).max(1) as f32;
    (fit >= MIN_FIT).then(|| AlbumFit {
        release: id,
        release_title: release["title"].as_str().map(str::to_string),
        matched,
        fit,
        conflicts: Vec::new(),
        editions: 1,
        release_type: ReleaseType::of(release),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const REL: &str = "1a5b6a49-4c4f-4d18-9e3d-1c4d1b0a7a3e";
    const REL2: &str = "2b6c7b5a-5d5a-4e29-8f4e-2d5e2c1b8b4f";

    fn rec(i: u32) -> String {
        format!("00000000-0000-4000-8000-{i:012}")
    }

    /// A release of `n` tracks "Song i", each 200 + i seconds.
    fn release(n: u32) -> Value {
        json!({
            "id": REL,
            "title": "Album",
            "media": [{"position": 1, "track-count": n, "tracks": (1..=n).map(|i| json!({
                "position": i, "number": i.to_string(), "title": format!("Song {i}"),
                "length": (200 + i as u64) * 1000, "recording": {"id": rec(i)}
            })).collect::<Vec<_>>()}]
        })
    }

    fn file(i: u32) -> FolderFile {
        FolderFile {
            track: i as i64,
            title: format!("Song {i}"),
            artist: "Band".into(),
            album: Some("Album (Remastered)".into()),
            album_artist: Some("Band".into()),
            disc_no: None,
            track_no: Some(i),
            // Ripped a second longer than MusicBrainz says
            duration_ms: Some((201 + i as u64) * 1000),
            release: None,
        }
    }

    #[test]
    fn a_folder_that_is_the_album_fits_it_whole() {
        let files: Vec<FolderFile> = (1..=10).map(file).collect();
        let a = folder_album(&files).unwrap();
        assert_eq!(a.artist, "Band");
        assert_eq!(release_query(&a), "release:\"Album\" AND artist:\"Band\"");
        let fit = fit_release(&files, &release(10)).unwrap();
        assert_eq!(fit.matched.len(), 10);
        assert_eq!(
            (fit.matched[3].track, fit.matched[3].recording),
            (4, Mbid::parse(&rec(4)).unwrap())
        );
        assert_eq!(fit.matched[3].title, "Song 4");
        assert_eq!(fit.fit, 1.0);
        assert!((fit.score() - 0.95).abs() < 1e-6);
    }

    #[test]
    fn a_folder_missing_a_track_still_fits() {
        let files: Vec<FolderFile> = (1..=12).filter(|i| *i != 7).map(file).collect();
        let fit = fit_release(&files, &release(12)).unwrap();
        assert_eq!(fit.matched.len(), 11);
        assert!(fit.score() > 0.9 && fit.score() < 0.95, "{}", fit.score());
    }

    #[test]
    fn a_bonus_track_is_left_for_the_fingerprint() {
        let mut files: Vec<FolderFile> = (1..=12).map(file).collect();
        let mut bonus = file(13);
        bonus.title = "Demo".into();
        files.push(bonus);
        let fit = fit_release(&files, &release(12)).unwrap();
        assert_eq!(fit.matched.len(), 12);
        assert!(!fit.matched.iter().any(|m| m.track == 13));
    }

    #[test]
    fn a_compilation_folder_of_mixed_artists_is_no_album() {
        // A local mix as the scanner stores it ("Various Artists"): searched for as one, but a
        // release of that name has other songs, so each goes on to the fingerprint
        let mix: Vec<FolderFile> = (1..=6)
            .map(|i| FolderFile {
                title: format!("Hit {i}"),
                artist: format!("Artist {i}"),
                album_artist: Some("Various Artists".into()),
                album: Some("Summer Mix".into()),
                duration_ms: Some(180_000),
                ..file(i)
            })
            .collect();
        let a = folder_album(&mix).unwrap();
        assert_eq!(
            release_query(&a),
            "release:\"Summer Mix\" AND artist:\"Various Artists\""
        );
        assert_eq!(fit_release(&mix, &release(6)), None);
        // A compilation MusicBrainz has (its songs, its lengths) fits like any album
        let various: Vec<FolderFile> = (1..=6)
            .map(|i| FolderFile {
                artist: format!("Artist {i}"),
                album_artist: Some("Various Artists".into()),
                ..file(i)
            })
            .collect();
        assert_eq!(fit_release(&various, &release(6)).unwrap().matched.len(), 6);
        // No album artist (a remote share, whose folders the scanner doesn't read), every song
        // by someone else: a mix, not an album
        let files: Vec<FolderFile> = (1..=6)
            .map(|i| FolderFile {
                artist: format!("Artist {i}"),
                album_artist: None,
                album: Some("Summer Mix".into()),
                ..file(i)
            })
            .collect();
        assert_eq!(folder_album(&files), None);
        // Songs from several albums in one folder: no album either
        let mut files: Vec<FolderFile> = (1..=4).map(file).collect();
        files[2].album = Some("Other Album".into());
        assert_eq!(folder_album(&files), None);
        // Without an album tag
        let mut files: Vec<FolderFile> = (1..=4).map(file).collect();
        files.iter_mut().for_each(|f| f.album = None);
        assert_eq!(folder_album(&files), None);
        // One artist without an album artist is an album
        let files: Vec<FolderFile> = (1..=4)
            .map(|i| FolderFile {
                album_artist: None,
                ..file(i)
            })
            .collect();
        assert_eq!(folder_album(&files).unwrap().artist, "Band");
    }

    #[test]
    fn wrong_lengths_titles_or_a_few_songs_of_a_big_release_do_not_fit() {
        // Another edition: every length is off by more than 3 s
        let mut files: Vec<FolderFile> = (1..=10).map(file).collect();
        files
            .iter_mut()
            .for_each(|f| f.duration_ms = f.duration_ms.map(|d| d + 5000));
        assert_eq!(fit_release(&files, &release(10)), None);
        // Other songs at those positions
        let files: Vec<FolderFile> = (1..=10)
            .map(|i| FolderFile {
                title: format!("Other {i}"),
                ..file(i)
            })
            .collect();
        assert_eq!(fit_release(&files, &release(10)), None);
        // Three songs of an 18-song best-of
        let files: Vec<FolderFile> = (1..=3).map(file).collect();
        assert_eq!(fit_release(&files, &release(18)), None);
        // Two files at one position
        let mut files: Vec<FolderFile> = (1..=4).map(file).collect();
        files.push(FolderFile { track: 99, ..file(2) });
        assert_eq!(fit_release(&files, &release(4)), None);
    }

    #[test]
    fn a_disc_folder_fits_its_disc_and_files_without_numbers_fit_by_title() {
        // Disc 2 of a two-disc release, in a folder of its own
        let mut rel = release(5);
        let mut d2 = rel["media"][0].clone();
        d2["position"] = json!(2);
        for (i, t) in d2["tracks"].as_array_mut().unwrap().iter_mut().enumerate() {
            t["recording"]["id"] = json!(rec(100 + i as u32));
        }
        rel["media"].as_array_mut().unwrap().push(d2);
        let files: Vec<FolderFile> = (1..=5)
            .map(|i| FolderFile {
                disc_no: Some(2),
                ..file(i)
            })
            .collect();
        let fit = fit_release(&files, &rel).unwrap();
        assert_eq!(fit.fit, 1.0);
        assert_eq!(fit.matched[0].recording, Mbid::parse(&rec(100)).unwrap());
        // No track numbers: the title and length decide
        let files: Vec<FolderFile> = (1..=5)
            .map(|i| FolderFile {
                track_no: None,
                ..file(i)
            })
            .collect();
        assert_eq!(fit_release(&files, &release(5)).unwrap().matched.len(), 5);
    }

    #[test]
    fn candidates_are_the_albums_releases_nearest_in_track_count_first() {
        let a = FolderAlbum {
            title: "Album (Deluxe)".into(),
            artist: "The Band".into(),
            release: None,
        };
        let answer = json!({"releases": [
            {"id": REL2, "score": 100, "title": "Album", "track-count": 14, "artist-credit": [{"name": "Band"}]},
            {"id": REL, "score": 90, "title": "Album", "media": [{"track-count": 6}, {"track-count": 6}], "artist-credit": [{"name": "Band", "joinphrase": " & "}, {"name": "Friends"}]},
            {"id": rec(1), "score": 100, "title": "Album", "track-count": 12, "artist-credit": [{"name": "Someone Else"}]},
            {"id": rec(2), "score": 100, "title": "Album Two", "track-count": 12, "artist-credit": [{"name": "Band"}]}
        ]});
        assert_eq!(
            release_candidates(&a, 12, &answer, 3),
            vec![Mbid::parse(REL).unwrap(), Mbid::parse(REL2).unwrap()]
        );
    }

    fn edition(id: &str, n: u32, other: &[u32]) -> Value {
        let mut r = release(n);
        r["id"] = json!(id);
        r["title"] = json!(format!("Album ({id})"));
        for i in other {
            r["media"][0]["tracks"][(*i - 1) as usize]["recording"]["id"] = json!(rec(100 + i));
        }
        r
    }

    /// Two editions fit the folder equally well (a remaster and the original, say): where they
    /// name the same recording for a file it is that recording, whichever edition the folder is;
    /// where they name different recordings the file stays a choice for the owner, never one of
    /// them picked silently.
    #[test]
    fn equal_editions_share_only_the_recordings_they_agree_on() {
        let files: Vec<FolderFile> = (1..=4).map(file).collect();
        let a = fit_release(&files, &edition(REL, 4, &[])).unwrap();
        let same = fit_release(&files, &edition(REL2, 4, &[])).unwrap();
        let m = settle_editions(vec![a.clone(), same], &folder_album(&files).unwrap()).unwrap();
        assert_eq!(m.matched.len(), 4);
        assert!(m.conflicts.is_empty());
        assert_eq!(m.editions, 2);
        assert_eq!(m.release, Mbid::parse(REL).unwrap());
        // Songs 3 and 4 are other recordings on the second edition
        let other = fit_release(&files, &edition(REL2, 4, &[3, 4])).unwrap();
        let m = settle_editions(vec![a.clone(), other], &folder_album(&files).unwrap()).unwrap();
        let tracks: Vec<i64> = m.matched.iter().map(|x| x.track).collect();
        assert_eq!(tracks, vec![1, 2]);
        assert_eq!(m.conflicts.len(), 2);
        let c = &m.conflicts[0];
        assert_eq!(c.track, 3);
        let recs: Vec<String> = c.options.iter().map(|o| o.recording.to_string()).collect();
        assert_eq!(recs, vec![rec(3), rec(103)]);
        assert_eq!(c.options[1].release, Mbid::parse(REL2).unwrap());
        assert_eq!(
            c.options[1].release_title.as_deref(),
            Some("Album (2b6c7b5a-5d5a-4e29-8f4e-2d5e2c1b8b4f)")
        );
        // A better fit wins as before: the other edition lacks a song, so it is no rival
        let files5: Vec<FolderFile> = (1..=5).map(file).collect();
        let whole = fit_release(&files5, &edition(REL, 5, &[])).unwrap();
        let short = fit_release(&files5, &edition(REL2, 4, &[2])).unwrap();
        assert!(short.fit < whole.fit);
        let m = settle_editions(vec![short, whole], &folder_album(&files5).unwrap()).unwrap();
        assert_eq!((m.editions, m.matched.len(), m.conflicts.len()), (1, 5, 0));
        assert_eq!(m.release, Mbid::parse(REL).unwrap());
        assert_eq!(settle_editions(vec![], &folder_album(&files).unwrap()), None);
    }

    /// A live take, a remix, an edit or a mono mix is another recording: one at the right place
    /// and length doesn't fit a file whose title doesn't say so (and the other way round), unless
    /// the album itself says it (a live album). A remaster's words change nothing.
    #[test]
    fn versions_must_agree_between_the_file_and_the_track() {
        let mut files: Vec<FolderFile> = (1..=10).map(file).collect();
        files[4].title = "Song 5 (Radio Edit)".into();
        files[5].title = "Song 6 - 2011 Remaster".into();
        let mut r = release(10);
        r["media"][0]["tracks"][1]["title"] = json!("Song 2 (Live)");
        r["media"][0]["tracks"][2]["title"] = json!("Song 3 - Remix");
        r["media"][0]["tracks"][3]["title"] = json!("Song 4 [Mono]");
        let fit = fit_release(&files, &r).unwrap();
        let tracks: Vec<i64> = fit.matched.iter().map(|m| m.track).collect();
        assert_eq!(tracks, vec![1, 6, 7, 8, 9, 10]);
        assert!((fit.fit - 0.6).abs() < 1e-6, "{}", fit.fit);
        // A live album: its tracks may say (Live) when the files don't
        let live: Vec<FolderFile> = (1..=4)
            .map(|i| FolderFile {
                album: Some("Live in Paris".into()),
                ..file(i)
            })
            .collect();
        let mut r = release(4);
        r["title"] = json!("Live in Paris");
        r["release-group"] = json!({"primary-type": "Album", "secondary-types": ["Live"]});
        for i in 0..4 {
            r["media"][0]["tracks"][i]["title"] = json!(format!("Song {} (live)", i + 1));
        }
        assert_eq!(fit_release(&live, &r).unwrap().matched.len(), 4);
        // Words that are part of a song's name are no version: "Live Forever" is not live
        assert!(titles_agree("Live Forever", "Live Forever"));
        assert_eq!(version_marks("Live Forever"), Vec::<&str>::new());
        assert_eq!(version_marks("Song (Live at Wembley)"), vec!["live"]);
        assert_eq!(version_marks("Song - Original Mix"), Vec::<&str>::new());
        assert_eq!(version_marks("Song (Extended Mix)"), vec!["extended", "mix"]);
    }

    /// Numbers: a file without one fits by title and length only when exactly one track agrees;
    /// two files at one number, or two numberless files on one track, are not this release.
    #[test]
    fn missing_and_duplicate_numbers() {
        let mut r = release(6);
        // Two tracks of the same name and length (an intro and its reprise)
        r["media"][0]["tracks"][5]["title"] = json!("Song 1");
        r["media"][0]["tracks"][5]["length"] = json!(201_000);
        let mut files: Vec<FolderFile> = (1..=6).map(file).collect();
        files[0].track_no = None;
        let fit = fit_release(&files, &r).unwrap();
        let tracks: Vec<i64> = fit.matched.iter().map(|m| m.track).collect();
        assert_eq!(
            tracks,
            vec![2, 3, 4, 5],
            "the numberless song 1 could be either: left"
        );
        // Two numberless files with one title and length: the second has no track of its own
        let mut files: Vec<FolderFile> = (1..=5).map(file).collect();
        files.iter_mut().for_each(|f| f.track_no = None);
        files.push(FolderFile {
            track: 99,
            ..files[1].clone()
        });
        assert_eq!(fit_release(&files, &release(5)), None);
        // Two files at one number
        let mut files: Vec<FolderFile> = (1..=5).map(file).collect();
        files[4].track_no = Some(4);
        files[4].title = "Song 4".into();
        files[4].duration_ms = files[3].duration_ms;
        assert_eq!(fit_release(&files, &release(5)), None);
        // Most of an album: the songs it has are matched, the fit says how much
        let files: Vec<FolderFile> = (1..=12).filter(|i| i % 4 != 0).map(file).collect();
        let fit = fit_release(&files, &release(12)).unwrap();
        assert_eq!(fit.matched.len(), 9);
        assert!((fit.fit - 0.75).abs() < 1e-6);
    }

    /// Fix round 1, item 4: the words that name a version count, not only its kind: Alice's
    /// remix is not Bob's, a live take at Wembley is not one at Knebworth. Brackets, a featured
    /// artist or a remaster note change nothing.
    #[test]
    fn named_versions_must_be_the_same_version() {
        let agree = |f: &str, t: &str| versions_agree(f, None, t, None);
        assert!(!agree("Song (Alice Remix)", "Song (Bob Remix)"));
        assert!(!agree("Song (Live at Wembley)", "Song (Live at Knebworth)"));
        assert!(!agree("Song (Radio Edit)", "Song (Club Edit)"));
        assert!(agree("Song (Alice Remix)", "Song [Alice Remix]"));
        assert!(agree("Song - Alice Remix", "Song (Alice remix)"));
        assert!(agree("Song (feat. Carol) [Alice Remix]", "Song (Alice Remix)"));
        assert!(agree("Song (2011 Remaster)", "Song"));
        assert!(agree(
            "Song (Live at Wembley) [Remastered]",
            "Song (Live at Wembley)"
        ));
        // At the job's boundary: same place, same length, another remix is no fit
        let mut files: Vec<FolderFile> = (1..=5).map(file).collect();
        files[1].title = "Song 2 (Alice Remix)".into();
        files[2].title = "Song 3 (Live at Wembley)".into();
        let mut r = release(5);
        r["media"][0]["tracks"][1]["title"] = json!("Song 2 (Bob Remix)");
        r["media"][0]["tracks"][2]["title"] = json!("Song 3 (Live at Knebworth)");
        let fit = fit_release(&files, &r).unwrap();
        let tracks: Vec<i64> = fit.matched.iter().map(|m| m.track).collect();
        assert_eq!(tracks, vec![1, 4, 5]);
    }

    /// PR #250 review: the album lane's version evidence. A live take fits a plain file only on a
    /// release MusicBrainz types as Live (or a file/album that says live in brackets), not because
    /// a word of the album's name is "live"; a recording MusicBrainz marks by its disambiguation
    /// (a re-recording) fits no file that doesn't say so; and an album whose name says it is
    /// another version ("(Taylor's Version)") only looks at releases named so.
    #[test]
    fn version_evidence_in_the_album_lane() {
        let live_tracks = |r: &mut Value| {
            for i in 0..4 {
                r["media"][0]["tracks"][i]["title"] = json!(format!("Song {} (live)", i + 1));
            }
        };
        let files = |album: &str| -> Vec<FolderFile> {
            (1..=4)
                .map(|i| FolderFile {
                    album: Some(album.into()),
                    ..file(i)
                })
                .collect()
        };
        // Named "Live Forever", typed as a plain album: no evidence
        let mut r = release(4);
        r["title"] = json!("Live Forever");
        live_tracks(&mut r);
        assert_eq!(fit_release(&files("Live Forever"), &r), None);
        // Typed Live by MusicBrainz: it is the live album
        r["release-group"] = json!({"primary-type": "Album", "secondary-types": ["Live"]});
        assert_eq!(fit_release(&files("Live Forever"), &r).unwrap().matched.len(), 4);
        // The album tag says live in brackets
        let mut r = release(4);
        live_tracks(&mut r);
        assert_eq!(fit_release(&files("Album (Live)"), &r).unwrap().matched.len(), 4);
        // A re-recording, marked only by its disambiguation
        let mut r = release(10);
        for i in 0..10 {
            r["media"][0]["tracks"][i]["recording"]["disambiguation"] = json!("re-recording");
        }
        let plain: Vec<FolderFile> = (1..=10).map(file).collect();
        assert_eq!(fit_release(&plain, &r), None);
        // "(Taylor's Version)" folder: only releases so named are candidates
        let a = FolderAlbum {
            title: "1989 (Taylor's Version)".into(),
            artist: "Band".into(),
            release: None,
        };
        let answer = json!({"releases": [
            {"id": REL, "score": 100, "title": "1989", "track-count": 12, "artist-credit": [{"name": "Band"}]},
            {"id": REL2, "score": 90, "title": "1989 (Taylor's Version)", "track-count": 12, "artist-credit": [{"name": "Band"}]}
        ]});
        assert_eq!(
            release_candidates(&a, 12, &answer, 3),
            vec![Mbid::parse(REL2).unwrap()]
        );
        // Neutral words in the name change nothing: "Album (Remastered)" still finds "Album"
        let b = FolderAlbum {
            title: "Album (2011 Remaster)".into(),
            artist: "Band".into(),
            release: None,
        };
        let answer = json!({"releases": [{"id": REL, "score": 100, "title": "Album", "track-count": 12, "artist-credit": [{"name": "Band"}]}]});
        assert_eq!(
            release_candidates(&b, 12, &answer, 3),
            vec![Mbid::parse(REL).unwrap()]
        );
    }

    #[test]
    fn compact_answer_keeps_artist_ids_on_release_and_search() {
        let lookup = json!({
            "id": REL,
            "title": "Album",
            "artist-credit": [{
                "name": "Band",
                "joinphrase": "",
                "artist": {"id": "11111111-1111-1111-1111-111111111111", "name": "Band", "sort-name": "Band"}
            }],
            "release-group": {"id": "22222222-2222-2222-2222-222222222222", "title": "Album"},
            "media": [{"position": 1, "track-count": 1, "tracks": [{"position": 1, "title": "One", "recording": {"id": "33333333-3333-3333-3333-333333333333", "title": "One"}}]}],
            "text-representation": {"language": "eng"}
        });
        let compacted = compact_answer(&lookup);
        assert_eq!(
            compacted["artist-credit"][0]["artist"]["id"],
            "11111111-1111-1111-1111-111111111111"
        );
        assert!(compacted["artist-credit"][0]["artist"].get("sort-name").is_none());
        assert!(compacted.get("text-representation").is_none());

        let search = json!({
            "releases": [{
                "id": REL,
                "score": 100,
                "title": "Album",
                "track-count": 1,
                "artist-credit": [{
                    "name": "Band",
                    "artist": {"id": "11111111-1111-1111-1111-111111111111", "name": "Band"}
                }],
                "release-group": {"id": "22222222-2222-2222-2222-222222222222", "primary-type": "Album"}
            }]
        });
        let compacted_search = compact_answer(&search);
        assert_eq!(
            compacted_search["releases"][0]["artist-credit"][0]["artist"]["id"],
            "11111111-1111-1111-1111-111111111111"
        );
    }
}
