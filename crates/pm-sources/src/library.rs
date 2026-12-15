//! A person's own music on a service, read live: the songs, albums and artists they saved there
//! and their playlists (shown as Collections), one page at a time. The node and the phone answer
//! `GET /v1/sources/{tidal|qobuz}/library/{kind}` with the same [`Page`], so one Library page
//! works in both.

use crate::types::SourceHit;
use serde::{Deserialize, Serialize};

/// What part of the person's music on the service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Tracks,
    Albums,
    Artists,
    Playlists,
    /// Albums of the artists they saved, released lately, newest first (Home's "New from artists
    /// you like"): not their own music, so it pages no further than one page.
    New,
}

impl Kind {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "tracks" => Some(Self::Tracks),
            "albums" => Some(Self::Albums),
            "artists" => Some(Self::Artists),
            "playlists" => Some(Self::Playlists),
            "new" => Some(Self::New),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tracks => "tracks",
            Self::Albums => "albums",
            Self::Artists => "artists",
            Self::Playlists => "playlists",
            Self::New => "new",
        }
    }
}

/// How many items one page holds at most.
pub const PAGE: u32 = 50;

/// The furthest a page may start (a paging loop never runs away).
pub const MAX_OFFSET: u32 = 10_000;

/// One page of the person's music on a service, newest saved first.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Page {
    pub source: String,
    pub kind: String,
    pub items: Vec<SourceHit>,
    /// How many there are in all, when the service says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// The offset of the next page, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<u32>,
}

/// Discover: songs in the vein of the ones the person saved that they haven't saved, each with
/// why it is there (`reasons[i]` for `items[i]`), for one week.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Picks {
    pub source: String,
    pub items: Vec<SourceHit>,
    pub reasons: Vec<String>,
    /// Read from only part of the saved songs (a page that didn't answer): not kept for the week,
    /// a song saved further back could be among the picks.
    #[serde(skip)]
    pub partial: bool,
}

/// How many saved songs Discover starts from, and how many songs it gives.
pub const DISCOVER_SEEDS: usize = 5;
pub const DISCOVER_PICKS: usize = 20;
/// How many saved songs Discover reads to leave them out.
pub const DISCOVER_KNOWN: usize = 1000;

/// How long Discover's answers that are not kept for the week (it found nothing, or failed) are
/// kept per key: each Home visit would otherwise ask the service the same dozens of pages again.
pub const DISCOVER_RETRY: std::time::Duration = std::time::Duration::from_secs(5 * 60);

/// One recent Discover answer: when it came, and what it was.
type Recent = (std::time::Instant, Result<Picks, crate::SourceError>);

/// Discover's recent answers that are not kept for the week, per key (see [`DISCOVER_RETRY`]).
#[derive(Default)]
pub struct DiscoverRecent(std::sync::Mutex<std::collections::HashMap<String, Recent>>);

impl DiscoverRecent {
    /// The answer kept for `key`, while it is recent.
    pub fn get(&self, key: &str) -> Option<Result<Picks, crate::SourceError>> {
        let m = self.0.lock().expect("discover recent");
        m.get(key)
            .filter(|(at, _)| at.elapsed() < DISCOVER_RETRY)
            .map(|(_, r)| r.clone())
    }

    /// Keep `r` for `key` when it found nothing, was read from part of the saved songs, or failed;
    /// a missing or refused sign-in (401, 403, 412) is not kept (signing in again shows Discover
    /// at once), nor are whole picks (the week's copy keeps them).
    pub fn note(&self, key: &str, r: &Result<Picks, crate::SourceError>) {
        let keep = match r {
            Ok(p) => p.items.is_empty() || p.partial,
            Err(e) => !matches!(e.status.as_u16(), 401 | 403 | 412),
        };
        let mut m = self.0.lock().expect("discover recent");
        m.retain(|_, (at, _)| at.elapsed() < DISCOVER_RETRY);
        if keep {
            m.insert(key.to_string(), (std::time::Instant::now(), r.clone()));
        }
    }
}

/// This week (days since 1970 / 7): Discover is the same all week for a person.
pub fn week() -> i64 {
    today().div_euclid(7)
}

/// Discover's songs from what each seed (its title, its similar songs) gave: one from each seed in
/// turn, none the person saved (`known` URIs), none twice, at most `limit`.
pub fn mix(
    source: &str,
    seeds: Vec<(String, Vec<SourceHit>)>,
    known: &std::collections::HashSet<String>,
    limit: usize,
) -> Picks {
    let mut seen = known.clone();
    let mut out = Picks {
        source: source.into(),
        ..Default::default()
    };
    let longest = seeds.iter().map(|(_, h)| h.len()).max().unwrap_or(0);
    'all: for i in 0..longest {
        for (title, hits) in &seeds {
            let Some(h) = hits.get(i) else { continue };
            let Some(uri) = h.uri.clone() else { continue };
            if !seen.insert(uri) {
                continue;
            }
            out.items.push(h.clone());
            out.reasons.push(format!("Because you saved “{title}”"));
            if out.items.len() >= limit {
                break 'all;
            }
        }
    }
    out
}

/// The offset of the page after one at `offset` that gave `got` items of `total`.
pub fn next_offset(offset: u32, got: usize, limit: u32, total: Option<u64>) -> Option<u32> {
    let end = offset.saturating_add(got as u32);
    let more = match total {
        Some(t) => u64::from(end) < t,
        None => got as u32 >= limit,
    };
    (more && got > 0 && end <= MAX_OFFSET).then_some(end)
}

/// The page bounds asked for: `limit` within 1..=[`PAGE`], `offset` at most [`MAX_OFFSET`].
pub fn bounds(offset: Option<u32>, limit: Option<u32>) -> (u32, u32) {
    (
        offset.unwrap_or(0).min(MAX_OFFSET),
        limit.unwrap_or(PAGE).clamp(1, PAGE),
    )
}

/// How many saved artists a "new" page looks at, how many of each one's releases, and how far
/// back a release counts as new.
pub const NEW_ARTISTS: usize = 15;
pub const NEW_PER_ARTIST: u32 = 10;
pub const NEW_DAYS: i64 = 180;

/// A release date (`2026-11-28`, or with a time after it) as days since 1970, for "released
/// lately"; `None` when it isn't one.
pub fn day_of(date: &str) -> Option<i64> {
    let d = date.get(..10)?;
    let mut it = d.split('-');
    let (y, m, dd): (i64, i64, i64) = (
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
    );
    if !(1..=12).contains(&m) || !(1..=31).contains(&dd) {
        return None;
    }
    // Days from civil (Howard Hinnant's algorithm)
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + dd - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

/// The newest of `releases` (hit, release day) released within [`NEW_DAYS`] of `today` (and not
/// after it), one per id, newest first, at most `limit`.
pub fn newest(mut releases: Vec<(SourceHit, i64)>, today: i64, limit: usize) -> Vec<SourceHit> {
    releases.retain(|(_, d)| *d <= today && today - *d <= NEW_DAYS);
    releases.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.id.cmp(&b.0.id)));
    let mut seen = std::collections::HashSet::new();
    releases
        .into_iter()
        .filter(|(h, _)| seen.insert(h.id.clone()))
        .map(|(h, _)| h)
        .take(limit)
        .collect()
}

/// Today as days since 1970.
pub fn today() -> i64 {
    crate::now_unix().div_euclid(86_400)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_end_where_the_service_says() {
        assert_eq!(next_offset(0, 50, 50, Some(120)), Some(50));
        assert_eq!(next_offset(100, 20, 50, Some(120)), None);
        assert_eq!(next_offset(0, 50, 50, None), Some(50));
        assert_eq!(next_offset(0, 10, 50, None), None);
        assert_eq!(next_offset(0, 0, 50, Some(99)), None, "an empty page ends it");
        assert_eq!(next_offset(MAX_OFFSET, 50, 50, Some(1 << 30)), None);
        assert_eq!(bounds(Some(1 << 30), Some(0)), (MAX_OFFSET, 1));
        assert_eq!(bounds(None, Some(500)), (0, PAGE));
        assert_eq!(Kind::parse("albums"), Some(Kind::Albums));
        assert_eq!(Kind::parse("../x"), None);
    }

    #[test]
    fn new_releases_are_the_latest_once_each() {
        assert_eq!(day_of("1970-01-02"), Some(1));
        assert_eq!(day_of("2026-12-14T00:00:00Z"), Some(20_801));
        assert_eq!(day_of("2026-13-01"), None);
        let hit = |id: &str| SourceHit {
            id: id.into(),
            ..Default::default()
        };
        let today = day_of("2026-12-14").unwrap();
        let got = newest(
            vec![
                (hit("album:old"), today - 400),
                (hit("album:a"), today - 3),
                (hit("album:b"), today - 1),
                (hit("album:a"), today - 3),
                (hit("album:future"), today + 30),
            ],
            today,
            10,
        );
        let ids: Vec<&str> = got.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, ["album:b", "album:a"]);
    }

    #[test]
    fn discover_takes_one_from_each_seed_in_turn_and_nothing_saved() {
        let hit = |n: u32| SourceHit {
            id: format!("track:{n}"),
            uri: Some(format!("tidal:track:{n}")),
            ..Default::default()
        };
        let known: std::collections::HashSet<String> = ["tidal:track:2".to_string()].into();
        let p = mix(
            "tidal",
            vec![
                ("A".into(), vec![hit(1), hit(2), hit(3)]),
                ("B".into(), vec![hit(1), hit(4)]),
            ],
            &known,
            10,
        );
        let ids: Vec<&str> = p.items.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(
            ids,
            ["track:1", "track:4", "track:3"],
            "one each in turn; saved and repeats left out"
        );
        assert_eq!(
            p.reasons,
            [
                "Because you saved “A”",
                "Because you saved “B”",
                "Because you saved “A”"
            ]
        );
    }

    #[test]
    fn discover_keeps_a_while_what_found_nothing_or_failed_but_not_a_refused_sign_in() {
        let r = DiscoverRecent::default();
        let empty = Picks::default();
        r.note("a", &Ok(empty.clone()));
        assert_eq!(r.get("a"), Some(Ok(empty)));
        let busy = crate::SourceError::new(crate::StatusCode::BAD_GATEWAY, "busy");
        r.note("b", &Err(busy.clone()));
        assert_eq!(r.get("b"), Some(Err(busy)));
        r.note(
            "c",
            &Err(crate::SourceError::new(
                crate::StatusCode::UNAUTHORIZED,
                "signed out",
            )),
        );
        assert_eq!(r.get("c"), None);
        let found = Picks {
            source: "tidal".into(),
            items: vec![SourceHit::default()],
            reasons: vec!["why".into()],
            ..Default::default()
        };
        r.note("d", &Ok(found.clone()));
        assert_eq!(r.get("d"), None, "picks are the week's copy's");
        let part = Picks {
            partial: true,
            ..found
        };
        r.note("e", &Ok(part.clone()));
        assert_eq!(
            r.get("e"),
            Some(Ok(part)),
            "a read from part of them only a while"
        );
        r.note(
            "f",
            &Err(crate::SourceError::new(
                crate::StatusCode::PRECONDITION_FAILED,
                "sign in",
            )),
        );
        assert_eq!(r.get("f"), None);
    }
}
