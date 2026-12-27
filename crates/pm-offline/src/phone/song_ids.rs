//! The MusicBrainz IDs of a service's song in phone mode, so that it gets the labels Pinakes keeps
//! under them: its ISRC (TIDAL and Qobuz send it) names a recording and its artists at MusicBrainz,
//! as on the node (`pm-api`'s `suggested_tags`). Exact identifiers only, never a title. Everything
//! is kept in `data.json`, and MusicBrainz is asked at most once a second.

use super::{data, item, qobuz, tidal, Phone};
use axum::http::StatusCode;
use pm_library::musicbrainz::{gap_after, MusicBrainzClient, MusicBrainzConfig};
use pm_library::suggested_tags::{artist_uri, recording_uri};
use pm_library::LibraryError;
use pm_model::ids::{parse_pinakes_uri, Isrc, MusicUri};
use pm_pubky::tags_util::{ERROR_RETRY_SECS, NONE_RETRY_SECS, OK_REFRESH_SECS};
use pm_sources::SourceError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

/// The newest songs of the person's that are looked up.
pub(super) const MAX_SONGS: usize = 500;
/// Of a recording's artists, the first ones (as MusicBrainz credits them).
pub(super) const MAX_ARTISTS: usize = 3;
const MAX_PER_PASS: usize = 25;
/// How long a service may take to name a song's ISRC.
const SERVICE_TIMEOUT: Duration = Duration::from_secs(10);

/// What a service said a song's ISRC is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SongIsrc {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    /// When to ask again; with an ISRC never.
    #[serde(default)]
    pub next_retry_at: i64,
}

/// What MusicBrainz has under an ISRC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct IsrcIds {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artist_names: Vec<String>,
    #[serde(default)]
    pub next_retry_at: i64,
}

/// `uri` (canonical) as a song this looks up: a TIDAL or Qobuz song, or an ISRC's MusicBrainz link.
enum Song {
    Service(&'static str, String),
    Isrc(String),
}

fn song_of(uri: &str) -> Option<Song> {
    if let Some((svc, kind, id)) = item::service_item_of_url(uri) {
        return (kind == "track").then_some(Song::Service(svc, id));
    }
    match MusicUri::parse(uri) {
        Ok(MusicUri::Isrc { isrc }) => Some(Song::Isrc(isrc.to_string())),
        _ => None,
    }
}

/// The ISRC known for a song's canonical link.
pub(super) fn isrc_of(l: &data::Local, uri: &str) -> Option<String> {
    match song_of(uri)? {
        Song::Isrc(isrc) => Some(isrc),
        Song::Service(..) => l.suggested_song_isrc.get(uri)?.isrc.clone(),
    }
}

/// What MusicBrainz said of the song behind a canonical link.
pub(super) fn ids_of<'a>(l: &'a data::Local, uri: &str) -> Option<&'a IsrcIds> {
    l.suggested_isrc_ids.get(&isrc_of(l, uri)?)
}

/// Whether the song's ISRC or its MusicBrainz IDs are still to be asked for, or again. Without
/// MusicBrainz's labels at Pinakes they are of no use.
pub(super) fn due(l: &data::Local, uri: &str, now: i64) -> bool {
    if l.suggested_catalogue_on != Some(true) {
        return false;
    }
    let isrc = match song_of(uri) {
        None => return false,
        Some(Song::Isrc(isrc)) => isrc,
        Some(Song::Service(..)) => match l.suggested_song_isrc.get(uri) {
            None => return true,
            Some(SongIsrc {
                isrc: None,
                next_retry_at,
            }) => return *next_retry_at <= now,
            Some(SongIsrc { isrc: Some(isrc), .. }) => isrc.clone(),
        },
    };
    l.suggested_isrc_ids
        .get(&isrc)
        .is_none_or(|ids| ids.next_retry_at <= now)
}

/// The person's newest songs with a service's or an ISRC's link: opened, played, tagged, bookmarked.
pub(super) fn songs(l: &data::Local) -> Vec<String> {
    const MICROS: i64 = 1_000_000;
    let wanted = l.suggested_wanted.iter().map(|(u, (_, at))| (u, *at));
    let tagged = l.tags.values().map(|t| (&t.uri, t.created_at / MICROS));
    let bookmarked = l.bookmarks.iter().map(|(u, at)| (u, *at / MICROS));
    let mut newest: HashMap<String, i64> = HashMap::new();
    for (uri, at) in wanted.chain(tagged).chain(bookmarked) {
        if let Some(canon) = parse_pinakes_uri(uri).filter(|c| song_of(c).is_some()) {
            let kept = newest.entry(canon).or_insert(at);
            *kept = at.max(*kept);
        }
    }
    let mut out: Vec<(String, i64)> = newest.into_iter().collect();
    out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    out.truncate(MAX_SONGS);
    out.into_iter().map(|(u, _)| u).collect()
}

/// The MusicBrainz links of those songs, with their kinds: what to ask Pinakes for.
pub(super) fn links(l: &data::Local) -> Vec<(String, &'static str)> {
    let mut out = Vec::new();
    for ids in songs(l).iter().filter_map(|u| ids_of(l, u)) {
        out.extend(ids.recording.iter().map(|r| (recording_uri(r), "track")));
        out.extend(ids.artists.iter().map(|a| (artist_uri(a), "artist")));
    }
    out
}

/// The recordings known only as another link's song: no songs of their own.
pub(super) fn recordings(l: &data::Local) -> HashSet<String> {
    let ids = l.suggested_isrc_ids.values();
    ids.filter_map(|i| i.recording.as_deref().map(recording_uri))
        .collect()
}

/// `sources` (`song`, `album`, `artist` and a link) with the MusicBrainz links of their songs, still
/// in the order song, album, artist; and the names of those artists.
pub(super) fn with_ids(l: &data::Local, sources: &[(&str, &str)]) -> (Vec<(String, String)>, Vec<String>) {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut names = Vec::new();
    let mut push = |from: &str, uri: String| {
        if !out.iter().any(|(_, u)| *u == uri) {
            out.push((from.to_string(), uri));
        }
    };
    let mut artists = Vec::new();
    for (from, uri) in sources {
        push(from, (*uri).to_string());
        let canon = parse_pinakes_uri(uri).unwrap_or_else(|| (*uri).to_string());
        if let Some(ids) = (*from == "song").then(|| ids_of(l, &canon)).flatten() {
            if let Some(r) = &ids.recording {
                push("song", recording_uri(r));
            }
            artists.extend(ids.artists.iter().map(|a| artist_uri(a)));
            names.extend(ids.artist_names.iter().cloned());
        }
    }
    for a in artists {
        push("artist", a);
    }
    let rank = |from: &str| match from {
        "song" => 0,
        "album" => 1,
        _ => 2,
    };
    out.sort_by_key(|(from, _)| rank(from));
    (out, names)
}

/// Whether the service of this song can be asked now (signed in and on).
fn answers(p: &Phone, uri: &str) -> bool {
    match song_of(uri) {
        Some(Song::Service("tidal", _)) => tidal::streams(p),
        Some(Song::Service(..)) => qobuz::streams(p),
        Some(Song::Isrc(_)) => true,
        None => false,
    }
}

async fn ask_service(p: &Arc<Phone>, svc: &str, id: &str) -> Result<Option<String>, SourceError> {
    let ask = async {
        if svc == "tidal" {
            let sess = tidal::session(p).await?;
            return pm_sources::tidal::catalog::track_isrc(&p.http, &p.tidal.v1_base, &sess, id).await;
        }
        let (app, sess) = qobuz::ready(p)?;
        pm_sources::qobuz::track_isrc(&p.http, &app, &sess.token, id)
            .await
            .map_err(|e| qobuz::failed(p, e))
    };
    match tokio::time::timeout(SERVICE_TIMEOUT, ask).await {
        Ok(Err(e)) if e.status == StatusCode::NOT_FOUND => Ok(None),
        Ok(answer) => answer,
        Err(_) => Err(SourceError::new(
            StatusCode::GATEWAY_TIMEOUT,
            format!("{svc} took too long"),
        )),
    }
}

/// Keeps what was learnt about a song, and forgets songs that are no longer among [`songs`].
fn keep(p: &Phone, f: impl FnOnce(&mut data::Local)) -> bool {
    data::change(p, |l| {
        f(l);
        if l.suggested_song_isrc.len() > MAX_SONGS || l.suggested_isrc_ids.len() > MAX_SONGS {
            let songs: HashSet<String> = songs(l).into_iter().collect();
            l.suggested_song_isrc.retain(|u, _| songs.contains(u));
            let isrcs: HashSet<String> = songs.iter().filter_map(|u| isrc_of(l, u)).collect();
            l.suggested_isrc_ids.retain(|i, _| isrcs.contains(i));
        }
    })
    .is_ok()
}

fn musicbrainz(p: &Phone, interval: Duration) -> Option<MusicBrainzClient> {
    let base = p.mb_base.read().unwrap_or_else(|e| e.into_inner()).clone();
    // A test's phone never asks the real MusicBrainz
    #[cfg(any(test, feature = "test-hooks"))]
    if base == pm_library::musicbrainz::DEFAULT_BASE {
        return None;
    }
    // (the app's name and page: no contact of the person's goes out)
    let mut cfg = MusicBrainzConfig::for_app(pm_sources::lyrics::phone_user_agent());
    cfg.base_url = base;
    cfg.min_interval = interval;
    MusicBrainzClient::new(cfg).ok()
}

/// Asks for the ISRCs and MusicBrainz IDs that are due, newest songs first, `interval` apart (longer
/// once MusicBrainz asks for it). Whether more wait that can be asked now.
pub(super) async fn look_up(p: &Arc<Phone>, start_epoch: u64, interval: Duration) -> bool {
    let (Some(mb), Ok(l)) = (musicbrainz(p, interval), data::load(p)) else {
        return false;
    };
    let now = super::suggested::now_unix();
    let mut todo = songs(&l);
    todo.retain(|u| due(&l, u, now) && (isrc_of(&l, u).is_some() || answers(p, u)));
    let mut more = todo.len() > MAX_PER_PASS;
    todo.truncate(MAX_PER_PASS);
    drop(l);

    let mut silent: HashSet<&'static str> = HashSet::new();
    let (mut gap, mut refusals, mut errors) = (Duration::ZERO, 0, 0);
    for (n, uri) in todo.iter().enumerate() {
        if n > 0 {
            gap = gap_after(gap, mb.refusals() > refusals, interval);
            refusals = mb.refusals();
            tokio::time::sleep(gap.max(interval)).await;
        }
        let Ok(l) = data::load(p) else { return false };
        if p.closed() || p.pinakes_epoch() != start_epoch || !super::suggested::enabled(&l) {
            return false;
        }
        // (another song of this pass can have had the same ISRC)
        if !due(&l, uri, super::suggested::now_unix()) {
            continue;
        }
        let isrc = match (isrc_of(&l, uri), song_of(uri)) {
            (Some(isrc), _) => isrc,
            (None, Some(Song::Service(svc, id))) if !silent.contains(svc) => {
                let answer = ask_service(p, svc, &id).await;
                let wait = if answer.is_ok() {
                    NONE_RETRY_SECS
                } else {
                    ERROR_RETRY_SECS
                };
                if let Err(e) = &answer {
                    // It refuses or doesn't answer: its other songs wait for another time
                    tracing::debug!(svc, "phone mode: no ISRC: {}", e.message);
                    silent.insert(svc);
                    more = false;
                }
                let isrc = answer.ok().flatten();
                let isrc = isrc.and_then(|i| Isrc::parse(&i).ok()).map(|i| i.to_string());
                let row = SongIsrc {
                    isrc: isrc.clone(),
                    next_retry_at: super::suggested::now_unix() + wait,
                };
                if !keep(p, |l| {
                    l.suggested_song_isrc.insert(uri.clone(), row);
                }) {
                    return false;
                }
                match isrc {
                    Some(isrc) => isrc,
                    None => continue,
                }
            }
            _ => continue,
        };
        // (the ISRC just learnt can be one that is known)
        if data::load(p).is_ok_and(|l| !due(&l, uri, super::suggested::now_unix())) {
            continue;
        }
        let Ok(code) = Isrc::parse(&isrc) else { continue };
        let (found, wait) = match mb.isrc_recording_and_artists(&code).await {
            Ok(Some(found)) => (Some(found), OK_REFRESH_SECS),
            Ok(None) => (None, NONE_RETRY_SECS),
            // Not reachable: the next pass asks
            Err(LibraryError::MusicBrainzNetwork(_)) => return false,
            Err(e) => {
                tracing::debug!(%isrc, "phone mode: MusicBrainz did not answer: {e}");
                (None, ERROR_RETRY_SECS)
            }
        };
        errors = if wait == ERROR_RETRY_SECS { errors + 1 } else { 0 };
        let kept = keep(p, |l| {
            let ids = l.suggested_isrc_ids.entry(isrc).or_default();
            ids.next_retry_at = super::suggested::now_unix() + wait;
            // (what was known stays when there is no new answer)
            if let Some((recording, artists)) = found {
                let (artists, names): (Vec<_>, Vec<_>) = artists
                    .into_iter()
                    .take(MAX_ARTISTS)
                    .map(|(id, name)| (id.to_string(), name))
                    .unzip();
                ids.recording = Some(recording.to_string());
                ids.artists = artists;
                ids.artist_names = names;
            }
        });
        if !kept || errors >= 3 {
            return false;
        }
    }
    more
}

#[cfg(test)]
mod tests {
    use super::super::suggested;
    use super::*;
    use axum::extract::{Path, State};
    use axum::response::{IntoResponse, Response};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use pm_pubky::config::DEFAULT_PINAKES_BASE;
    use serde_json::{json, Value};
    use std::sync::Mutex;

    const REC: &str = "11111111-1111-4111-8111-111111111111";
    const ART: &str = "22222222-2222-4222-8222-222222222222";
    const LINK: &str = "https://tidal.com/track/42";

    /// TIDAL, MusicBrainz and Pinakes in one stand-in, which notes what each was asked. Pinakes
    /// doesn't list its catalogues, has no card for the recording and labels for the artist.
    #[derive(Default)]
    struct World {
        tidal: Mutex<Vec<String>>,
        musicbrainz: Mutex<Vec<String>>,
        looked_up: Mutex<Vec<String>>,
        /// MusicBrainz knows no ISRC
        unknown: bool,
    }

    impl World {
        fn asked(&self) -> (usize, usize, usize) {
            let links = self.looked_up.lock().unwrap();
            (
                self.tidal.lock().unwrap().len(),
                self.musicbrainz.lock().unwrap().len(),
                links.iter().filter(|u| u.contains(REC)).count(),
            )
        }
    }

    async fn track(State(w): State<Arc<World>>, Path(id): Path<String>) -> Json<Value> {
        w.tidal.lock().unwrap().push(id);
        // (the title is another artist's: nothing goes by it)
        Json(json!({ "id": 42, "title": "Bohemian Rhapsody", "isrc": "NL-ABC-12-34567" }))
    }

    async fn isrc(State(w): State<Arc<World>>, Path(isrc): Path<String>) -> Response {
        w.musicbrainz.lock().unwrap().push(isrc);
        if w.unknown {
            return StatusCode::NOT_FOUND.into_response();
        }
        let artist = json!({ "name": "Dr. X", "artist": { "id": ART, "name": "Dr. X" } });
        Json(json!({ "recordings": [{ "id": REC, "artist-credit": [artist] }] })).into_response()
    }

    async fn lookup(State(w): State<Arc<World>>, Json(body): Json<Value>) -> Json<Vec<Value>> {
        let uris: Vec<String> = serde_json::from_value(body["uris"].clone()).unwrap();
        w.looked_up.lock().unwrap().extend(uris.iter().cloned());
        let known = pm_pubky::pinakes::WELL_KNOWN_LABELLED;
        let labelled = |u: &String| u.contains(ART) || known.contains(&u.as_str());
        let card =
            |u| json!({ "id": "c", "uri": u, "status": "ok", "labels": ["hard-techno", "dr-x", "gabber"] });
        Json(uris.into_iter().filter(labelled).map(card).collect())
    }

    async fn phone(world: Arc<World>, dir: &tempfile::TempDir) -> Arc<Phone> {
        let app = Router::new()
            .route("/v1/tracks/{id}", get(track))
            .route("/isrc/{isrc}", get(isrc))
            .route("/v1/info", get(|| async { Json(json!({ "version": "0.2.0" })) }))
            .route("/v1/resources/lookup", post(lookup))
            .route("/v1/resolve", post(|| async { StatusCode::NOT_FOUND }))
            .with_state(world);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: super::super::TidalConf {
                v1_base: format!("{base}/v1"),
                ..Default::default()
            },
        })
        .unwrap();
        p.set_pinakes_base(&base);
        p.set_musicbrainz_base(&base);
        let session = pm_sources::tidal::full::Session {
            access_token: "t".into(),
            expires_at: pm_sources::now_unix() + 3600,
            country: "CH".into(),
            user_id: Some("42".into()),
            ..Default::default()
        };
        let signed_in = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(session),
            ..Default::default()
        };
        let state = serde_json::to_string(&signed_in).unwrap();
        p.store()
            .put(pm_sources::tidal::full::STATE_KEY, Some(&state))
            .unwrap();
        data::change(&p, |l| {
            suggested::record_wanted_in_local(l, "https://tidal.com/browse/track/42", "track");
        })
        .unwrap();
        p
    }

    #[tokio::test]
    async fn a_qobuz_songs_isrc_comes_from_qobuz() {
        use pm_sources::qobuz;
        let _one_at_a_time = qobuz::API_TEST_LOCK.lock().await;
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        let track = || async { Json(json!({ "id": 7, "title": "X", "isrc": "NLABC1234567" })) };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route("/track/get", get(track));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        qobuz::set_api_base(&base);
        let app = json!({ "id": "app1", "secret": "s", "from": "test" }).to_string();
        let session = json!({ "token": "t", "user_id": "9" });
        let state = json!({ "enabled": true, "quality": "cd", "session": session }).to_string();
        p.store().put(qobuz::APP_KEY, Some(&app)).unwrap();
        p.store().put(qobuz::STATE_KEY, Some(&state)).unwrap();
        let link = "https://open.qobuz.com/track/7";
        data::change(&p, |l| {
            l.suggested_wanted.clear();
            suggested::record_wanted_in_local(l, link, "track");
        })
        .unwrap();
        suggested::pass(&p).await;
        let l = data::load(&p).unwrap();
        assert_eq!(ids_of(&l, link).unwrap().artists, [ART]);
        assert!(!suggested::tags_for_sources(&l, &[("song", link)]).is_empty());
        assert_eq!(world.asked(), (0, 1, 1));
    }

    fn labels(p: &Phone) -> Vec<(String, String)> {
        let l = data::load(p).unwrap();
        suggested::tags_for_sources(&l, &[("song", LINK)])
            .into_iter()
            .map(|t| (t.from, t.label))
            .collect()
    }

    #[tokio::test]
    async fn a_tidal_song_gets_its_artists_labels_through_its_isrc() {
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        suggested::pass(&p).await;
        let from_artist = |l: &str| ("artist".to_string(), l.to_string());
        assert_eq!(labels(&p), [from_artist("hard-techno"), from_artist("gabber")]);
        assert_eq!(*world.tidal.lock().unwrap(), ["42"]);
        assert_eq!(*world.musicbrainz.lock().unwrap(), ["NLABC1234567"]);

        // One song, not one more for its recording, and nothing is asked twice
        let l = data::load(&p).unwrap();
        let songs = suggested::merged_songs(&p, &l);
        assert_eq!(songs.len(), 1);
        assert!(songs[0].has_ok_suggested && songs[0].keys.contains(&format!("mb:{REC}")));
        let asked = world.asked();
        suggested::pass(&p).await;
        assert_eq!((asked, world.asked()), ((1, 1, 1), (1, 1, 1)));
        // A suggestion is no tag of the person's, and nothing waits to be written for it
        assert!(l.tags.is_empty() && l.pending.is_empty());
    }

    #[tokio::test]
    async fn a_song_musicbrainz_doesnt_know_has_no_labels_and_is_asked_again_later() {
        let world = Arc::new(World {
            unknown: true,
            ..Default::default()
        });
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        for _ in 0..3 {
            suggested::pass(&p).await;
        }
        assert!(labels(&p).is_empty());
        assert_eq!(world.asked(), (1, 1, 0));
        // Weeks later: MusicBrainz again, TIDAL not (an ISRC doesn't change)
        data::change(&p, |l| {
            for ids in l.suggested_isrc_ids.values_mut() {
                assert!(ids.next_retry_at > suggested::now_unix() + 86_400);
                ids.next_retry_at = 0;
            }
        })
        .unwrap();
        suggested::pass(&p).await;
        assert_eq!(world.asked(), (1, 2, 0));
    }

    #[tokio::test]
    async fn the_phone_starts_with_the_one_default_and_leaves_a_former_one() {
        let at = |saved: Option<&'static str>| {
            let dir = tempfile::tempdir().unwrap();
            let data = json!({ "suggested_pinakes_base": saved });
            std::fs::write(dir.path().join("data.json"), data.to_string()).unwrap();
            let p = Phone::open(super::super::Config {
                dir: dir.path().to_path_buf(),
                cache: dir.path().join("streams"),
                version: "test".into(),
                pubky: None,
                tidal: Default::default(),
            })
            .unwrap();
            let used = suggested::effective_pinakes_base(&p, &data::load(&p).unwrap());
            assert_eq!(p.pinakes_snapshot().1, used);
            used
        };
        assert_eq!(at(None), DEFAULT_PINAKES_BASE);
        assert_eq!(at(Some("https://pinakes.pubky.org")), DEFAULT_PINAKES_BASE);
        assert_eq!(
            at(Some("https://pinakes.example.org/")),
            "https://pinakes.example.org"
        );
        assert_eq!(data::pubky_config().pinakes_base, DEFAULT_PINAKES_BASE);
    }

    #[tokio::test]
    async fn a_changed_default_drops_the_old_labels_and_its_wait() {
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world, &dir).await;
        data::change(&p, |l| {
            l.suggested_source_sig = Some("https://old.example|cat:0".into());
            l.suggested_cooldown_until = suggested::now_unix() + 9_000;
            let old = data::StoredSuggested {
                uri: LINK.into(),
                kind: "track".into(),
                labels: vec!["from-before".into()],
                status: "ok".into(),
                next_retry_at: i64::MAX,
                ..Default::default()
            };
            l.suggested_cache.insert(LINK.into(), old);
            l.bookmarks.insert(LINK.into(), 1);
        })
        .unwrap();
        suggested::pass(&p).await;
        let found: Vec<String> = labels(&p).into_iter().map(|(_, l)| l).collect();
        assert_eq!(found, ["hard-techno", "gabber"]);
        assert!(data::load(&p).unwrap().bookmarks.contains_key(LINK));
    }
}
