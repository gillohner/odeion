//! Download on the node: a TIDAL or Qobuz song, album or collection saved as files into the
//! node's library (`<data>/service-downloads/<Artist>/<Album>/NN Title.flac`, a library folder
//! of its own, scanned when a download ends), tagged, with its cover, at the best quality the
//! owner's account streams. The owner's own (the node's library is theirs), with their own
//! sign-in. Only streams the service sends unencrypted (`pm_sources::tidal::full` refuses an
//! encrypted one; nothing is decrypted). TIDAL's official API gives previews only: a download
//! from TIDAL needs its full tracks switched on.
//!
//! - `POST /v1/sources/{tidal|qobuz}/downloads {id}`: `track:…`, `album:…` or `playlist:…`.
//! - `GET /v1/sources/downloads`: the jobs (newest first).
//! - `DELETE /v1/sources/downloads/{job}`: cancel.

use crate::accounts::{asking, Who, ASKING};
use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use pm_sources::download::{self, Meta};
use pm_sources::types::{SourceItem, SourceTrack};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

const KEEP_DONE: usize = 20;
/// The most downloads waiting or running at once.
const MAX_WAITING: usize = 20;

/// A cover picture: its bytes and media type.
type Cover = (Vec<u8>, String);
/// Room kept free on the disk the downloads are on.
const KEEP_FREE: u64 = 2 << 30;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Job {
    pub id: String,
    pub source: String,
    pub item: String,
    pub title: String,
    pub total: usize,
    pub done: usize,
    pub failed: usize,
    /// `queued`, `running`, `done`, `failed`, `cancelled`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Default)]
struct Jobs {
    list: Mutex<Vec<(Job, Arc<AtomicBool>)>>,
    running: tokio::sync::Mutex<()>,
}

fn jobs() -> &'static Jobs {
    static J: OnceLock<Jobs> = OnceLock::new();
    J.get_or_init(Default::default)
}

fn update(id: &str, f: impl FnOnce(&mut Job)) {
    let mut l = jobs().list.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((j, _)) = l.iter_mut().find(|(j, _)| j.id == id) {
        f(j);
    }
}

fn cancelled(id: &str) -> bool {
    let l = jobs().list.lock().unwrap_or_else(|e| e.into_inner());
    l.iter()
        .find(|(j, _)| j.id == id)
        .is_none_or(|(_, c)| c.load(Ordering::SeqCst))
}

/// Where downloads go: a library folder of their own.
pub(crate) fn downloads_dir(s: &NodeState) -> std::path::PathBuf {
    s.data_dir().join("service-downloads")
}

#[derive(Debug, Deserialize)]
pub(crate) struct Start {
    id: String,
}

fn new_id() -> String {
    format!("{:016x}", rand::random::<u64>())
}

/// The songs of an item, each with its tags.
pub(crate) fn songs_of(it: &SourceItem) -> Vec<(SourceTrack, Meta)> {
    let collection = it.id.starts_with("playlist:");
    let single = it.id.starts_with("track:");
    // A song's album: its album's page, or for one song the album its page names ("From …"); a
    // collection's songs keep their own albums, which its page doesn't say (nor their covers)
    let album = if collection {
        None
    } else if single {
        it.description
            .as_deref()
            .and_then(|d| d.strip_prefix("From "))
            .map(str::to_string)
    } else {
        Some(it.title.clone())
    };
    it.tracks
        .iter()
        .filter(|t| !t.url.is_empty())
        .map(|t| {
            let meta = Meta {
                title: t.title.clone(),
                artist: t
                    .artist
                    .clone()
                    .or_else(|| (!collection).then(|| it.creator.clone()).flatten()),
                // (an album's songs stay in one folder, whatever edition the service names for one of them)
                album: if collection || single {
                    t.album.clone().or_else(|| album.clone())
                } else {
                    album.clone()
                },
                album_artist: (!collection && !single).then(|| it.creator.clone()).flatten(),
                track_no: (!collection && !single).then_some(t.track_no).flatten(),
                disc_no: (!collection && !single).then_some(t.disc_no).flatten(),
                year: (!collection).then_some(it.year).flatten(),
                isrc: None,
                cover: t
                    .image
                    .clone()
                    .or_else(|| (!collection).then(|| it.image.clone()).flatten()),
            };
            (t.clone(), meta)
        })
        .collect()
}

/// `POST /v1/sources/{source}/downloads`.
pub(crate) async fn start(
    State(s): State<Arc<NodeState>>,
    Path(source): Path<String>,
    Json(body): Json<Start>,
) -> Result<(StatusCode, Json<Job>), ApiError> {
    if source != "tidal" && source != "qobuz" {
        return Err(ApiError::not_found("downloads are from TIDAL or Qobuz"));
    }
    let who = asking();
    if who == Who::Nobody {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "downloads go into the owner's library",
        ));
    }
    let svc = crate::streaming::find(&source)?;
    let it = svc.item(&s, &body.id).await?;
    let songs = songs_of(&it);
    if songs.is_empty() {
        return Err(ApiError::not_found("nothing here can be downloaded"));
    }
    let waiting = {
        let l = jobs().list.lock().unwrap_or_else(|e| e.into_inner());
        l.iter()
            .filter(|(j, _)| j.state == "queued" || j.state == "running")
            .count()
    };
    if waiting >= MAX_WAITING {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "wait for the downloads under way to end",
        ));
    }
    let job = Job {
        id: new_id(),
        source: source.clone(),
        item: body.id.clone(),
        title: it.title.clone(),
        total: songs.len(),
        done: 0,
        failed: 0,
        state: "queued".into(),
        current: None,
        error: None,
    };
    {
        let mut l = jobs().list.lock().unwrap_or_else(|e| e.into_inner());
        l.push((job.clone(), Arc::new(AtomicBool::new(false))));
        let finished = |j: &Job| matches!(j.state.as_str(), "done" | "failed" | "cancelled");
        let mut over = l
            .iter()
            .filter(|(j, _)| finished(j))
            .count()
            .saturating_sub(KEEP_DONE);
        l.retain(|(j, _)| {
            let old = over > 0 && finished(j);
            if old {
                over -= 1;
            }
            !old
        });
    }
    let (s2, id) = (s.clone(), job.id.clone());
    tokio::spawn(ASKING.scope(who.clone(), async move { run(s2, who, id, source, songs).await }));
    Ok((StatusCode::ACCEPTED, Json(job)))
}

/// `GET /v1/sources/downloads`.
pub(crate) async fn list() -> ApiResult<Vec<Job>> {
    let l = jobs().list.lock().unwrap_or_else(|e| e.into_inner());
    Ok(Json(l.iter().rev().map(|(j, _)| j.clone()).collect()))
}

/// `DELETE /v1/sources/downloads/{job}`.
pub(crate) async fn cancel(Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    let found = {
        let l = jobs().list.lock().unwrap_or_else(|e| e.into_inner());
        l.iter()
            .find(|(j, _)| j.id == id)
            .map(|(_, c)| c.store(true, Ordering::SeqCst))
            .is_some()
    };
    if !found {
        return Err(ApiError::not_found("no such download"));
    }
    update(&id, |j| {
        if j.state == "queued" {
            j.state = "cancelled".into();
        }
    });
    Ok(StatusCode::NO_CONTENT)
}

async fn run(s: Arc<NodeState>, who: Who, id: String, source: String, songs: Vec<(SourceTrack, Meta)>) {
    let _one = jobs().running.lock().await;
    if cancelled(&id) {
        update(&id, |j| j.state = "cancelled".into());
        return;
    }
    update(&id, |j| j.state = "running".into());
    let root = downloads_dir(&s);
    // What a download stopped by a restart left half-written (only one job runs at a time)
    clear_parts(&root);
    let mut cover: Option<(String, Option<Cover>)> = None;
    for (t, meta) in songs {
        if cancelled(&id) {
            update(&id, |j| {
                j.state = "cancelled".into();
                j.current = None;
            });
            break;
        }
        update(&id, |j| j.current = Some(t.title.clone()));
        let pic = match (&cover, &meta.cover) {
            (Some((u, c)), Some(m)) if u == m => c.clone(),
            (_, Some(m)) => {
                let m2 = m.clone();
                let c = tokio::task::spawn_blocking(move || download::fetch_cover_blocking(&m2))
                    .await
                    .ok()
                    .flatten();
                cover = Some((m.clone(), c.clone()));
                c
            }
            _ => None,
        };
        let (s2, who2, src, root2, job) = (s.clone(), who.clone(), source.clone(), root.clone(), id.clone());
        let r = tokio::task::spawn_blocking(move || {
            one(&s2, &who2, &src, &t, &meta, pic, &root2, &job)
                // (whatever ended it: a song left by a Cancel is not one that failed)
                .map_err(|e| if cancelled(&job) { "cancelled".into() } else { e })
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
        update(&id, |j| match &r {
            Ok(()) => j.done += 1,
            // (a song left by a Cancel is not one that failed)
            Err(e) if e == "cancelled" => {}
            Err(e) => {
                j.failed += 1;
                j.error = Some(e.clone());
            }
        });
    }
    // The downloads are a library folder of their own, scanned now
    add_to_library(&s).await;
    let stopped = cancelled(&id);
    update(&id, |j| {
        j.current = None;
        j.state = if stopped {
            "cancelled"
        } else if j.done == 0 {
            "failed"
        } else {
            "done"
        }
        .into();
    });
}

/// One song: its stream for `who`'s own sign-in, written into `root/<Artist>/<Album>/`, tagged.
#[allow(clippy::too_many_arguments)]
fn one(
    s: &NodeState,
    who: &Who,
    source: &str,
    t: &SourceTrack,
    meta: &Meta,
    cover: Option<Cover>,
    root: &std::path::Path,
    job: &str,
) -> Result<(), String> {
    let tid = t
        .url
        .strip_prefix(&format!("{source}:track:"))
        .ok_or("not a song of this service")?
        .to_string();
    // (a Cancel ends the wait for the account's turn too)
    let this = job.to_string();
    let stop = move || cancelled(&this);
    let (mut reader, ext): (Box<dyn std::io::Read + Send>, &'static str) = if source == "tidal" {
        let ep = crate::tidal::endpoints(s);
        // Hi-res sent in segments is an untaggable MP4: the song is asked again as a FLAC file
        let got = pm_sources::readahead::with_saving_until(stop, || {
            let first = crate::tidal_unofficial::open_blocking(&s.library, &ep, &tid, who);
            let again = matches!(&first, Ok(Some(f)) if f.segments.is_some());
            if again {
                drop(first);
                crate::tidal_unofficial::open_blocking_at(&s.library, &ep, &tid, who, Some("LOSSLESS"))
            } else {
                first
            }
        });
        match got {
            Ok(Some(f)) => (f.reader, f.ext),
            Ok(None) => return Err(
                "Downloads from TIDAL need its full tracks: switch them on under Settings › Music services"
                    .into(),
            ),
            Err(
                pm_sources::tidal::full::FullError::Mode(m)
                | pm_sources::tidal::full::FullError::Track(m)
                | pm_sources::tidal::full::FullError::PlayingElsewhere(m),
            ) => return Err(m),
        }
    } else {
        let st = crate::qobuz::load(&*s.library.lock().map_err(|_| "library")?, who);
        let format = pm_sources::qobuz::format_id(&st);
        // (in the account's turn, as a play: one fetch of an account at a time)
        let (_, sess) = crate::qobuz::ready(s, who).map_err(|e| e.message)?;
        let resp = download::qobuz_file_in_turn(
            crate::sources::http_client(),
            &pm_sources::qobuz::gate_account(&sess),
            stop,
            || {
                let r = crate::qobuz::file_url_blocking(&s.library, &tid, who);
                crate::qobuz::record(&s.library, who, &r);
                r.map_err(|e| match e {
                    pm_sources::qobuz::StreamError::Ended(e) => e.to_string(),
                    pm_sources::qobuz::StreamError::Mode(m)
                    | pm_sources::qobuz::StreamError::Track(m)
                    | pm_sources::qobuz::StreamError::Unavailable(m)
                    | pm_sources::qobuz::StreamError::PlayingElsewhere(m) => m,
                })
            },
        )?;
        let ext = if pm_sources::qobuz::content_type_for(format) == "audio/mpeg" {
            "mp3"
        } else {
            "flac"
        };
        (Box::new(resp), ext)
    };
    let dir = root.join(download::folder_of(meta));
    std::fs::create_dir_all(&dir).map_err(|e| format!("the folder can't be made: {e}"))?;
    if crate::copy_guard::room_for_staging(s, &dir)
        .space()
        .is_some_and(|sp| sp.free < KEEP_FREE)
    {
        return Err("the node's disk is too full for more downloads".into());
    }
    // (a song without its number in its tags keeps "Artist - Title" as its name)
    let named = if ext == "flac" || ext == "mp3" {
        meta.clone()
    } else {
        Meta {
            track_no: None,
            disc_no: None,
            ..meta.clone()
        }
    };
    let part = dir.join(format!(".dl-{}.part", new_id()));
    download::write_new(&mut reader, &part, &|| !cancelled(job), &|_| {})?;
    // A song whose tags can't be written is not kept (a damaged file never joins the library)
    if let Err(e) = download::tag(&part, ext, meta, cover.as_ref()) {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    // Never over a file that is there (a song of the same name gets " (2)")
    download::keep_new(&part, &dir, &named, ext)?;
    tracing::info!(source, "a song downloaded into the library");
    Ok(())
}

/// Half-written downloads (`.dl-*.part`) under `root`'s Artist/Album folders.
fn clear_parts(root: &std::path::Path) {
    let dirs = |p: &std::path::Path| -> Vec<std::path::PathBuf> {
        std::fs::read_dir(p)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect()
    };
    for artist in dirs(root) {
        for album in dirs(&artist) {
            for e in std::fs::read_dir(&album).into_iter().flatten().flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if n.starts_with(".dl-") && n.ends_with(".part") {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }
}

async fn add_to_library(s: &Arc<NodeState>) {
    let Ok(dir) = tokio::fs::canonicalize(downloads_dir(s)).await else {
        return;
    };
    let known = s
        .library
        .lock()
        .expect("library poisoned")
        .list_folders()
        .map(|f| f.into_iter().any(|(p, _)| p == dir))
        .unwrap_or(false);
    if !known {
        if s.library
            .lock()
            .expect("library poisoned")
            .add_folder(&dir)
            .is_err()
        {
            return;
        }
        s.watch_more(&dir);
        tracing::info!(dir = %dir.display(), "downloads from TIDAL and Qobuz are a library folder");
    }
    let _ = s.start_scan(vec![dir]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_albums_songs_carry_its_tags_and_a_collections_their_own() {
        let t = |n: u32| SourceTrack {
            title: format!("Song {n}"),
            track_no: Some(n),
            disc_no: None,
            duration_ms: None,
            format: "FLAC".into(),
            url: format!("tidal:track:{n}"),
            artist: None,
            ..Default::default()
        };
        let album = SourceItem {
            source: "tidal".into(),
            id: "album:1".into(),
            title: "Spaces".into(),
            creator: Some("Nils Frahm".into()),
            year: Some(2013),
            description: None,
            licence: None,
            image: Some("https://img/1.jpg".into()),
            url: String::new(),
            tracks: vec![
                t(1),
                SourceTrack {
                    disc_no: Some(2),
                    album: Some("Spaces (Live)".into()),
                    ..t(2)
                },
            ],
            library_album_id: None,
            ..Default::default()
        };
        let songs = songs_of(&album);
        assert_eq!(songs[1].1.disc_no, Some(2), "its disc too");
        assert_eq!(songs[1].1.album.as_deref(), Some("Spaces"));
        assert_eq!(songs[1].1.track_no, Some(2));
        assert_eq!(songs[1].1.artist.as_deref(), Some("Nils Frahm"));
        let collection = SourceItem {
            id: "playlist:abc".into(),
            ..album
        };
        let songs = songs_of(&collection);
        assert_eq!(songs[0].1.album, None, "a collection's song keeps its own album");
        assert_eq!(songs[0].1.track_no, None);
        assert_eq!(
            songs[0].1.cover, None,
            "nor the collection's picture as its cover"
        );
        assert_eq!(songs[0].1.artist, None, "nor its maker as its artist");
        // One song: its album is the one its page names, never its own title
        let single = SourceItem {
            id: "track:1".into(),
            title: "Song 1".into(),
            description: Some("From Spaces".into()),
            ..collection
        };
        let songs = songs_of(&single);
        assert_eq!(songs[0].1.album.as_deref(), Some("Spaces"));
        assert_eq!(songs[0].1.track_no, None);
    }
}
