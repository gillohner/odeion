//! An artist's page in phone mode (`GET /v1/item/artist/{id}`): what the service lists, with the
//! artist's most played songs. The two are read side by side, and the page waits only a little
//! longer for the songs than for the artist: later ones come with the page's next ask (`pending`).
//! `?play=1` (Play pressed on a page or a cover without songs) waits for them, and takes songs from a
//! few of the artist's releases when there are none. Both are kept for a while, so asking again
//! and Play after the page ask the service nothing more.

use super::{item, qobuz, tidal, Phone};
use pm_sources::types::{SourceArtist, SourceHit, SourceTrack};
use pm_sources::{SourceError, StatusCode};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

/// How many songs an artist's page lists, and Play starts.
const SONGS: usize = 20;
/// At most this many of the artist's releases are read for Play when there are no top songs.
const RELEASES: usize = 3;
/// How long the page waits for the top songs once the artist is there.
const TOP_WAIT: Duration = Duration::from_millis(1500);
/// How long Play waits for them before it goes to the releases (the page gives a Play 20 s).
const PLAY_WAIT: Duration = Duration::from_secs(5);
/// A read of the top songs is given up after this.
const TOP_FOR: Duration = Duration::from_secs(20);
/// One release's songs are given up after this.
const RELEASE_FOR: Duration = Duration::from_secs(4);
/// How long Play waits for them, from its start, when the releases gave nothing.
const LAST_WAIT: Duration = Duration::from_secs(17);
/// How long an artist and their songs are kept.
const KEEP: Duration = Duration::from_secs(10 * 60);
/// No top songs is asked again after this.
const NONE_FOR: Duration = Duration::from_secs(60);
/// A failed read of them is asked again after this: the cause (no network, say) may be gone.
const FAILED_FOR: Duration = Duration::from_secs(3);

type Songs = Result<Vec<SourceHit>, SourceError>;

/// A read of an artist's top songs, running or ended: whoever asks meanwhile takes its answer.
#[derive(Clone)]
struct Top {
    /// The answer, and when it came.
    songs: watch::Receiver<Option<(Instant, Songs)>>,
}

impl Top {
    /// Whether it still answers a new ask.
    fn stands(&self) -> bool {
        match &*self.songs.borrow() {
            // (a read cut off before it ended has no sender any more)
            None => self.songs.has_changed().is_ok(),
            Some((at, Ok(songs))) if !songs.is_empty() => at.elapsed() < KEEP,
            Some((at, Ok(_))) => at.elapsed() < NONE_FOR,
            Some((at, Err(_))) => at.elapsed() < FAILED_FOR,
        }
    }

    /// Its songs; `None` when they aren't there within `wait`.
    async fn within(&self, wait: Duration) -> Option<Songs> {
        let mut songs = self.songs.clone();
        let ended = tokio::time::timeout(wait, songs.wait_for(Option::is_some)).await;
        match ended {
            Ok(Ok(songs)) => songs.as_ref().map(|(_, songs)| songs.clone()),
            Ok(Err(_)) => Some(Err(SourceError::new(
                StatusCode::BAD_GATEWAY,
                "The top songs did not load",
            ))),
            Err(_) => None,
        }
    }
}

/// The artists looked at lately, per account, service and id.
#[derive(Default)]
pub(crate) struct Artists {
    read: Mutex<HashMap<String, (Instant, SourceArtist)>>,
    top: Mutex<HashMap<String, Top>>,
    /// The songs Play took from an artist's releases.
    releases: Mutex<HashMap<String, (Instant, Vec<Value>)>>,
    /// The reads under way that a second press waits for instead of asking again.
    turns: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// The turn for reading `what`, held until it is dropped: one read at a time, and the next looks
/// at what that one kept.
async fn turn(p: &Phone, what: String) -> tokio::sync::OwnedMutexGuard<()> {
    let turn = {
        let mut map = p.artists.turns.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, t| Arc::strong_count(t) > 1);
        map.entry(what).or_default().clone()
    };
    turn.lock_owned().await
}

fn kept<T: Clone>(map: &Mutex<HashMap<String, (Instant, T)>>, key: &str) -> Option<T> {
    let mut map = map.lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, (at, _)| at.elapsed() < KEEP);
    map.get(key).map(|(_, v)| v.clone())
}

fn keep<T>(map: &Mutex<HashMap<String, (Instant, T)>>, key: &str, v: T) {
    let mut map = map.lock().unwrap_or_else(|e| e.into_inner());
    map.insert(key.to_string(), (Instant::now(), v));
}

/// Where this person's artist is kept. An error when they have no sign-in for the service (nothing
/// is answered from what was kept before a sign-out).
async fn key_of(p: &Arc<Phone>, svc: &str, id: &str) -> Result<String, SourceError> {
    let account = match svc {
        "tidal" => tidal::session(p).await?.user_id,
        "qobuz" => qobuz::ready(p)?.1.user_id,
        _ => return Err(SourceError::not_found("artist pages are on TIDAL and Qobuz")),
    };
    Ok(format!("{svc}|{}|{id}", account.unwrap_or_default()))
}

async fn read_top(p: &Arc<Phone>, svc: &str, id: &str) -> Songs {
    p.ensure_source_on(svc)?;
    match svc {
        "tidal" => {
            let sess = tidal::session(p).await?;
            pm_sources::tidal::catalog::artist_top_tracks(&p.http, &p.tidal.v1_base, &sess, id, SONGS).await
        }
        "qobuz" => {
            let (app, sess) = qobuz::ready(p)?;
            pm_sources::qobuz::artist_top_tracks(&p.http, &app, &sess.token, id, SONGS).await
        }
        _ => Err(SourceError::not_found("artist pages are on TIDAL and Qobuz")),
    }
}

/// The artist's top songs: the read that stands, or a new one on its own task. `refresh`: one that
/// failed doesn't stand.
fn top_of(p: &Arc<Phone>, key: &str, svc: &'static str, id: &str, refresh: bool) -> Top {
    let mut map = p.artists.top.lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|k, t| {
        t.stands() && !(refresh && k == key && matches!(&*t.songs.borrow(), Some((_, Err(_)))))
    });
    if let Some(t) = map.get(key) {
        return t.clone();
    }
    let (tx, songs) = watch::channel(None);
    let top = Top { songs };
    map.insert(key.to_string(), top.clone());
    let (p, id) = (p.clone(), id.to_string());
    tokio::spawn(async move {
        let songs = tokio::time::timeout(TOP_FOR, read_top(&p, svc, &id))
            .await
            .unwrap_or_else(|_| Err(too_late(svc)));
        if let Err(e) = &songs {
            tracing::info!("phone mode: an artist's top songs did not load: {}", e.message);
        }
        let _ = tx.send(Some((Instant::now(), songs)));
    });
    top
}

/// A song of `artist`'s page from one of the service's lists.
fn row(h: &SourceHit, artist: &str) -> Value {
    json!({
        "no": null,
        "title": h.title,
        "artist": h.creator.as_deref().unwrap_or(artist),
        "duration_ms": h.duration_ms,
        "uri": h.uri,
        "page": h.url,
        "image": h.image,
        "id": pm_sources::pages::page_id(&h.url),
        "album": h.album,
        "album_id": h.album_url.as_deref().map(pm_sources::pages::page_id),
    })
}

/// A song of one of the artist's releases, as a hit.
fn hit_of(t: &SourceTrack, it: &pm_sources::types::SourceItem) -> Option<SourceHit> {
    let url = item::song_page(&t.url)?;
    Some(SourceHit {
        id: url.clone(),
        title: t.title.clone(),
        creator: t.artist.clone().or_else(|| it.creator.clone()),
        year: it.year,
        downloads: None,
        image: t.image.clone().or_else(|| it.image.clone()),
        kind: "track".into(),
        duration_ms: t.duration_ms,
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: Some(t.url.clone()),
        album: t.album.clone().or_else(|| Some(it.title.clone())),
        album_url: t.album_url.clone().or_else(|| Some(it.url.clone())),
        url,
    })
}

/// What is said when a service took too long.
fn too_late(svc: &str) -> SourceError {
    SourceError::new(
        StatusCode::GATEWAY_TIMEOUT,
        format!("{} did not answer in time", item::label(svc)),
    )
}

fn norm_title(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Key for collapsing duplicate editions of the same release (same role, creator, and title).
/// Releases without both a title and a creator never collapse by title alone.
fn release_edition_key(
    r: &pm_sources::types::ArtistRelease,
    is_credited: bool,
) -> Option<(bool, String, String)> {
    let title = norm_title(&r.hit.title);
    let creator = r
        .hit
        .creator
        .as_deref()
        .map(norm_title)
        .filter(|c| !c.is_empty())?;
    (!title.is_empty()).then_some((is_credited, creator, title))
}

/// Key for collapsing repeat appearances of the same recording across releases.
/// Requires non-empty title, artist, and duration so distinct recordings sharing a title stay separate.
fn song_dedup_key(h: &SourceHit) -> Option<(String, String, u64)> {
    let title = norm_title(&h.title);
    let artist = h.creator.as_deref().map(norm_title).filter(|a| !a.is_empty())?;
    let secs = h.duration_ms.map(|ms| ms / 1000)?;
    (!title.is_empty()).then_some((title, artist, secs))
}

fn build_page(
    page_id: &str,
    svc: &str,
    id: &str,
    a: &SourceArtist,
    songs: Vec<Value>,
    songs_failed: bool,
    pending: bool,
) -> Value {
    let mut v = item::artist_page(page_id, svc, a);
    v["total_ms"] = json!(songs
        .iter()
        .filter_map(|s| s["duration_ms"].as_u64())
        .sum::<u64>());
    v["plays_from"] = json!({
        "service": svc, "kind": "artist", "id": id, "label": item::label(svc), "url": a.url, "mode": "full",
    });
    v["songs"] = json!(songs);
    // (the page says so in the songs' place, with Try again)
    v["songs_failed"] = json!(songs_failed);
    v["pending"] = json!(pending);
    v
}

/// Songs from the artist's own releases, one release at a time, until there are enough, and whether
/// every release answered. Duplicate editions (same role, creator, and normalized title once a
/// playable edition has been read) and repeat recordings across releases are skipped. The error is
/// the first one, when there are no songs.
async fn from_releases(
    p: &Arc<Phone>,
    svc: &str,
    a: &SourceArtist,
) -> Result<(Vec<Value>, bool), SourceError> {
    let mut songs = Vec::new();
    let mut failed = None;
    let mut credited_songs = false;
    let mut credited_failed = false;
    let mut seen_ids = HashSet::new();
    let mut seen_releases = HashSet::new();
    let mut seen_songs = HashSet::new();
    let mut seen_uris = HashSet::new();
    let mut read = 0usize;
    for r in pm_sources::releases::to_play(&a.albums, &a.name, a.albums.len()) {
        let is_credited = pm_sources::releases::credited(r, &a.name);
        // Only fall back to appearances when credited releases finished cleanly with no playable songs.
        if !is_credited && (credited_songs || credited_failed) {
            break;
        }
        if !seen_ids.insert(r.hit.id.clone()) {
            continue;
        }
        let rel_key = release_edition_key(r, is_credited);
        if rel_key.as_ref().is_some_and(|k| seen_releases.contains(k)) {
            continue;
        }
        read += 1;
        let before = songs.len();
        match tokio::time::timeout(RELEASE_FOR, item::read_item(p, svc, &r.hit.id)).await {
            Ok(Ok(it)) => {
                for h in it.tracks.iter().filter_map(|t| hit_of(t, &it)) {
                    if h.uri.as_deref().is_some_and(|u| seen_uris.contains(u)) {
                        continue;
                    }
                    if let Some(key) = song_dedup_key(&h) {
                        if !seen_songs.insert(key) {
                            continue;
                        }
                    }
                    if let Some(u) = h.uri.as_deref() {
                        seen_uris.insert(u.to_string());
                    }
                    songs.push(row(&h, &a.name));
                }
                if songs.len() > before {
                    if let Some(key) = rel_key {
                        seen_releases.insert(key);
                    }
                    if is_credited {
                        credited_songs = true;
                    }
                }
            }
            Ok(Err(e)) => {
                if is_credited {
                    credited_failed = true;
                }
                failed = failed.or(Some(e));
            }
            Err(_) => {
                if is_credited {
                    credited_failed = true;
                }
                failed = failed.or(Some(too_late(svc)));
            }
        }
        if songs.len() >= SONGS || read >= RELEASES {
            break;
        }
    }
    songs.truncate(SONGS);
    match failed {
        Some(e) if songs.is_empty() => Err(e),
        failed => Ok((songs, failed.is_none())),
    }
}

/// The artist's page. `play`: with songs to play, wherever they come from (else the page as it is
/// shown, which never waits long for its songs); `refresh`: the artist is read again (Try again).
pub(crate) async fn page(
    p: &Arc<Phone>,
    page_id: &str,
    svc: &'static str,
    id: &str,
    play: bool,
    refresh: bool,
) -> Result<Value, SourceError> {
    if !matches!(svc, "tidal" | "qobuz") {
        return Err(SourceError::not_found("artist pages are on TIDAL and Qobuz"));
    }
    p.ensure_source_on(svc)?;
    let from = Instant::now();
    let key = key_of(p, svc, id).await?;
    let top = top_of(p, &key, svc, id, refresh);
    let reading = turn(p, format!("{key}|artist")).await;
    let a = match kept(&p.artists.read, &key).filter(|_| !refresh) {
        Some(a) => a,
        None => match item::read_artist(p, svc, id).await {
            Ok(a) => {
                // (a list that failed or came in part is asked again at the next look)
                if a.catalogue.as_ref().is_none_or(|c| c.error.is_none()) {
                    keep(&p.artists.read, &key, a.clone());
                }
                a
            }
            Err(e)
                if play
                    && p.is_source_active(svc)
                    && !matches!(
                        e.status,
                        StatusCode::UNAUTHORIZED
                            | StatusCode::FORBIDDEN
                            | StatusCode::NOT_FOUND
                            | StatusCode::BAD_REQUEST
                            | StatusCode::PRECONDITION_FAILED
                    ) =>
            {
                drop(reading);
                let left = LAST_WAIT.saturating_sub(from.elapsed());
                let songs = match top.within(left).await {
                    Some(Ok(songs)) if !songs.is_empty() => songs,
                    _ => return Err(e),
                };
                let name = songs
                    .iter()
                    .find_map(|h| h.creator.as_deref())
                    .unwrap_or("")
                    .to_string();
                let aid = id.strip_prefix("artist:").unwrap_or(id);
                let url = if svc == "tidal" {
                    pm_sources::tidal::catalog::page_url("artist", aid)
                } else {
                    pm_sources::qobuz::page_url("artist", aid)
                };
                let fallback = SourceArtist {
                    source: svc.into(),
                    id: format!("artist:{aid}"),
                    name,
                    image: None,
                    url,
                    albums: Vec::new(),
                    library_artist_id: None,
                    catalogue: None,
                };
                let rows = songs.iter().map(|h| row(h, &fallback.name)).collect();
                return Ok(build_page(page_id, svc, id, &fallback, rows, false, false));
            }
            Err(e) => return Err(e),
        },
    };
    drop(reading);
    let got = top.within(if play { PLAY_WAIT } else { TOP_WAIT }).await;
    let pending = got.is_none();
    let rows = |songs: Vec<SourceHit>| songs.iter().map(|h| row(h, &a.name)).collect::<Vec<_>>();
    let (mut songs, failed) = match got {
        Some(Ok(songs)) => (rows(songs), None),
        Some(Err(e)) => (Vec::new(), Some(e)),
        None => (Vec::new(), None),
    };
    let songs_failed = failed.is_some();
    if play && songs.is_empty() {
        let _reading = turn(p, format!("{key}|releases")).await;
        let releases = match kept(&p.artists.releases, &key) {
            Some(songs) => Ok(songs),
            None => from_releases(p, svc, &a).await.map(|(songs, whole)| {
                if whole && !songs.is_empty() {
                    keep(&p.artists.releases, &key, songs.clone());
                }
                songs
            }),
        };
        let (found, missed) = match releases {
            Ok(songs) => (songs, None),
            Err(e) => (Vec::new(), Some(e)),
        };
        songs = found;
        // Nothing there: the top songs still on their way are waited for after all
        if songs.is_empty() && pending {
            let left = LAST_WAIT.saturating_sub(from.elapsed());
            songs = rows(top.within(left).await.unwrap_or_else(|| Err(too_late(svc)))?);
        }
        // "Nothing plays" is only said when the service answered: what failed is said instead
        if songs.is_empty() {
            let listed = a.catalogue.as_ref().and_then(|c| c.error.clone());
            let unlisted = listed.map(|e| SourceError::new(StatusCode::BAD_GATEWAY, e));
            if let Some(e) = failed.or(missed).or(unlisted) {
                return Err(e);
            }
        }
    }
    Ok(build_page(
        page_id,
        svc,
        id,
        &a,
        songs,
        songs_failed,
        pending && !play,
    ))
}
