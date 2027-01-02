//! Download in phone mode: a TIDAL or Qobuz song, album or collection saved as files into the
//! phone's songs (the same store and names as songs added from the phone's files), tagged, with
//! its cover, at the best quality the person's account streams; they then play with no network.
//! (Saving one out of the app is the songs' own Save out.)
//!
//! - `POST /v1/sources/{tidal|qobuz}/downloads {id}`: `track:…`, `album:…` or `playlist:…`; a job.
//! - `GET /v1/sources/downloads`: the jobs (newest first), with their progress.
//! - `DELETE /v1/sources/downloads/{job}`: cancel (the song being fetched is left out whole).
//!
//! One song at a time, one job after the other. Only streams the service sends unencrypted
//! (`pm_sources::tidal::full` refuses an encrypted one). The store's size cap and free-space
//! check hold for each song.

use super::{err, item, qobuz, source_err, tidal, Phone};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::download::{self, Meta};
use pm_sources::types::{SourceItem, SourceTrack};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// How many finished jobs are kept for the list.
const KEEP_DONE: usize = 20;
/// The most downloads waiting or running at once.
const MAX_WAITING: usize = 20;
/// Maximum tracks allowed in one download job.
const MAX_JOB_TRACKS: usize = 250;
/// Maximum remaining tracks queued across all active download jobs.
const MAX_QUEUED_TRACKS: usize = 500;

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

/// A cover picture: its bytes and media type.
type Cover = (Vec<u8>, String);

/// How a song's stream is opened (on a blocking thread): its reader and the file's extension.
type Opener = Box<dyn FnOnce() -> Result<(Box<dyn std::io::Read + Send>, &'static str), String> + Send>;

/// The phone's download jobs.
#[derive(Default)]
pub struct Downloads {
    jobs: Mutex<Vec<(Job, Arc<AtomicBool>)>>,
    /// One job runs at a time.
    running: tokio::sync::Mutex<()>,
}

impl Downloads {
    fn list(&self) -> Vec<Job> {
        let jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        jobs.iter().rev().map(|(j, _)| j.clone()).collect()
    }

    fn update(&self, id: &str, f: impl FnOnce(&mut Job)) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((j, _)) = jobs.iter_mut().find(|(j, _)| j.id == id) {
            f(j);
        }
    }

    fn cancelled(&self, id: &str) -> bool {
        let jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        jobs.iter()
            .find(|(j, _)| j.id == id)
            .is_none_or(|(_, c)| c.load(Ordering::SeqCst))
    }

    pub(crate) fn cancel_source(&self, src: &str) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        for (j, cancel) in jobs.iter_mut() {
            if j.source == src {
                cancel.store(true, Ordering::SeqCst);
                if j.state == "queued" {
                    j.state = "cancelled".into();
                }
            }
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct Start {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    artist: Option<String>,
    #[serde(default)]
    album: Option<String>,
    #[serde(default)]
    image: Option<String>,
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The songs of an item, each with its tags (an album's: its title, artist and cover).
fn songs_of(it: &SourceItem) -> Vec<(SourceTrack, Meta)> {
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
                album: album
                    .clone()
                    .or_else(|| single.then(|| t.album.clone()).flatten()),
                album_artist: (!collection && !single).then(|| it.creator.clone()).flatten(),
                track_no: (!collection && !single).then_some(t.track_no).flatten(),
                disc_no: (!collection && !single).then_some(t.disc_no).flatten(),
                year: (!collection).then_some(it.year).flatten(),
                isrc: None,
                cover: (!collection).then(|| it.image.clone()).flatten(),
            };
            (t.clone(), meta)
        })
        .collect()
}

pub(crate) async fn start(
    State(p): State<Arc<Phone>>,
    Path(source): Path<String>,
    Json(body): Json<Start>,
) -> Response {
    if !matches!(
        source.as_str(),
        "tidal" | "qobuz" | "archive" | "podcasts" | "subsonic" | "jellyfin" | "plex"
    ) {
        return err(
            StatusCode::NOT_FOUND,
            "downloads are from TIDAL, Qobuz, Internet Archive, Podcasts or your own server",
        );
    }
    if let Err(e) = p.ensure_source_on(&source) {
        return source_err(e);
    }
    if source == "podcasts" {
        if let Some(ep_key) = body.id.strip_prefix("track:") {
            if ep_key.starts_with("u-") {
                let url = match pm_sources::podcasts::parse_stream_token(ep_key) {
                    Ok(u) => u,
                    Err(e) => return source_err(e),
                };
                if let Err(e) = pm_sources::guarded::parse_public_http_url(&url, &p.test_origins) {
                    return source_err(e);
                }
                let ep_title = body
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Podcast episode")
                    .to_string();
                let tr = SourceTrack {
                    title: ep_title.clone(),
                    track_no: None,
                    disc_no: None,
                    duration_ms: None,
                    format: "audio".into(),
                    url: pm_sources::podcasts::url_track_uri(&url),
                    artist: body.artist.clone(),
                    image: body.image.clone(),
                    album: body.album.clone(),
                    ..Default::default()
                };
                let meta = Meta {
                    title: ep_title,
                    artist: body.artist.clone().or_else(|| body.album.clone()),
                    album: body.album.clone(),
                    album_artist: body.artist.clone(),
                    track_no: None,
                    disc_no: None,
                    year: None,
                    isrc: None,
                    cover: body.image.clone(),
                };
                return enqueue_job(p, source, body.id, meta.title.clone(), vec![(tr, meta)]);
            }
            let feeds = super::radio_podcasts::feeds(&p);
            let Some((f, ep)) = pm_sources::podcasts::find_episode(&feeds, ep_key) else {
                return err(StatusCode::NOT_FOUND, "podcast episode not found");
            };
            let tr = SourceTrack {
                title: ep.title.clone(),
                track_no: None,
                disc_no: None,
                duration_ms: ep.duration_ms,
                format: ep.mime.clone().unwrap_or_else(|| "audio".into()),
                url: pm_sources::podcasts::ep_track_uri(&ep.id),
                artist: f.author.clone(),
                image: ep.image.clone().or_else(|| f.image.clone()),
                album: Some(f.title.clone()),
                album_url: None,
            };
            let meta = Meta {
                title: ep.title.clone(),
                artist: f.author.clone().or_else(|| Some(f.title.clone())),
                album: Some(f.title.clone()),
                album_artist: f.author.clone(),
                track_no: None,
                disc_no: None,
                year: None,
                isrc: None,
                cover: ep.image.clone().or_else(|| f.image.clone()),
            };
            return enqueue_job(p, source, body.id, ep.title, vec![(tr, meta)]);
        }
        let it = match item::read_item(&p, "podcasts", &body.id).await {
            Ok(it) => it,
            Err(e) => return source_err(e),
        };
        let songs = songs_of(&it);
        if songs.is_empty() {
            return err(StatusCode::NOT_FOUND, "nothing here can be downloaded");
        }
        enqueue_job(p, source, body.id, it.title, songs)
    } else if source == "archive" {
        if let Some(tok) = body.id.strip_prefix("track:") {
            let Some((item_id, file)) = pm_sources::archive::parse_track_token(tok) else {
                return err(StatusCode::BAD_REQUEST, "bad Internet Archive track token");
            };
            let it = match item::read_item(&p, "archive", &item_id).await {
                Ok(it) => it,
                Err(e) => return source_err(e),
            };
            let want_uri = pm_sources::archive::track_uri(&item_id, &file);
            let mut one_songs: Vec<(SourceTrack, Meta)> = songs_of(&it)
                .into_iter()
                .filter(|(t, _)| t.url == want_uri)
                .collect();
            if one_songs.is_empty() {
                return err(StatusCode::NOT_FOUND, "track not found in Internet Archive item");
            }
            one_songs.truncate(1);
            enqueue_job(p, source, body.id, one_songs[0].1.title.clone(), one_songs)
        } else {
            let it = match item::read_item(&p, "archive", &body.id).await {
                Ok(it) => it,
                Err(e) => return source_err(e),
            };
            let songs = songs_of(&it);
            if songs.is_empty() {
                return err(StatusCode::NOT_FOUND, "nothing here can be downloaded");
            }
            enqueue_job(p, source, body.id, it.title, songs)
        }
    } else {
        let it = match item::read_item(&p, &source, &body.id).await {
            Ok(it) => it,
            Err(e) => return source_err(e),
        };
        let songs = songs_of(&it);
        if songs.is_empty() {
            return err(StatusCode::NOT_FOUND, "nothing here can be downloaded");
        }
        enqueue_job(p, source, body.id, it.title, songs)
    }
}

fn enqueue_job(
    p: Arc<Phone>,
    source: String,
    item_id: String,
    title: String,
    songs: Vec<(SourceTrack, Meta)>,
) -> Response {
    if songs.len() > MAX_JOB_TRACKS {
        return err(
            StatusCode::BAD_REQUEST,
            "too many songs to download at once (at most 250 per download)",
        );
    }
    let expected_lineage = super::media_servers::is_media_server(&source)
        .then(|| super::media_servers::account_lineage(&p, &source));
    let (waiting, queued_tracks) = {
        let jobs = p.downloads.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut w = 0usize;
        let mut t = 0usize;
        for (j, _) in jobs.iter() {
            if j.state == "queued" || j.state == "running" {
                w += 1;
                t = t.saturating_add(j.total.saturating_sub(j.done.saturating_add(j.failed)));
            }
        }
        (w, t)
    };
    if waiting >= MAX_WAITING || queued_tracks.saturating_add(songs.len()) > MAX_QUEUED_TRACKS {
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "wait for the downloads under way to end",
        );
    }
    let job = Job {
        id: new_id(),
        source: source.clone(),
        item: item_id,
        title,
        total: songs.len(),
        done: 0,
        failed: 0,
        state: "queued".into(),
        current: None,
        error: None,
    };
    {
        let mut jobs = p.downloads.jobs.lock().unwrap_or_else(|e| e.into_inner());
        jobs.push((job.clone(), Arc::new(AtomicBool::new(false))));
        let finished = jobs
            .iter()
            .filter(|(j, _)| matches!(j.state.as_str(), "done" | "failed" | "cancelled"))
            .count();
        if finished > KEEP_DONE {
            let mut drop = finished - KEEP_DONE;
            jobs.retain(|(j, _)| {
                let old = drop > 0 && matches!(j.state.as_str(), "done" | "failed" | "cancelled");
                if old {
                    drop -= 1;
                }
                !old
            });
        }
    }
    let (p2, id) = (p.clone(), job.id.clone());
    tokio::spawn(async move { run(p2, id, source, songs, expected_lineage).await });
    (StatusCode::ACCEPTED, Json(job)).into_response()
}

pub(crate) async fn list(State(p): State<Arc<Phone>>) -> Response {
    Json(p.downloads.list()).into_response()
}

pub(crate) async fn cancel(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let found = {
        let jobs = p.downloads.jobs.lock().unwrap_or_else(|e| e.into_inner());
        jobs.iter()
            .find(|(j, _)| j.id == id)
            .map(|(_, c)| c.store(true, Ordering::SeqCst))
            .is_some()
    };
    if !found {
        return err(StatusCode::NOT_FOUND, "no such download");
    }
    p.downloads.update(&id, |j| {
        if j.state == "queued" {
            j.state = "cancelled".into();
        }
    });
    StatusCode::NO_CONTENT.into_response()
}

async fn run(
    p: Arc<Phone>,
    id: String,
    source: String,
    songs: Vec<(SourceTrack, Meta)>,
    expected_lineage: Option<String>,
) {
    let _one = p.downloads.running.lock().await;
    if p.downloads.cancelled(&id) {
        p.downloads.update(&id, |j| j.state = "cancelled".into());
        return;
    }
    p.downloads.update(&id, |j| j.state = "running".into());
    let mut cover: Option<(String, Option<Cover>)> = None;
    for (t, meta) in songs {
        if p.downloads.cancelled(&id) {
            break;
        }
        if let Some(ref lin) = expected_lineage {
            if super::media_servers::account_lineage(&p, &source) != *lin {
                p.downloads.cancel_source(&source);
                break;
            }
        }
        p.downloads.update(&id, |j| j.current = Some(t.title.clone()));
        // The cover once per album (each song of a collection has its own)
        let pic = match (&cover, &meta.cover) {
            (Some((u, c)), Some(m)) if u == m => c.clone(),
            (_, Some(m)) => {
                let c = if m.starts_with("/v1/sources/") {
                    super::media_servers::fetch_cover_for_download(&p, &source, m)
                        .await
                        .map(|(mime, data)| (data, mime))
                } else {
                    let m2 = m.clone();
                    let allow = p.test_origins.clone();
                    tokio::task::spawn_blocking(move || download::fetch_cover_blocking_guarded(&m2, &allow))
                        .await
                        .ok()
                        .flatten()
                };
                cover = Some((m.clone(), c.clone()));
                c
            }
            _ => None,
        };
        let r = one(&p, &source, &t, &meta, pic, &id, expected_lineage.as_deref()).await;
        p.downloads.update(&id, |j| match &r {
            Ok(()) => j.done += 1,
            // (a song left by a Cancel is not one that failed)
            Err(e) if e == "cancelled" => {}
            Err(e) => {
                j.failed += 1;
                j.error = Some(e.clone());
            }
        });
    }
    // (what was downloaded before a Cancel stays, and is copied as songs added are)
    super::files::copy_soon(&p);
    let stopped = p.downloads.cancelled(&id);
    p.downloads.update(&id, |j| {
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

fn download_ext_from(
    raw_ct: Option<&str>,
    ext_hint: Option<&str>,
    label: &str,
) -> Result<&'static str, String> {
    let fallback = match ext_hint {
        Some("flac") => "audio/flac",
        Some("opus") => "audio/opus",
        Some("ogg" | "oga") => "audio/ogg",
        Some("m4a" | "mp4") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("wav") => "audio/wav",
        _ => "audio/mpeg",
    };
    let safe = pm_sources::guarded::safe_audio_mime(raw_ct, fallback).map_err(|m| format!("{label}: {m}"))?;
    Ok(match safe {
        "audio/flac" => "flac",
        "audio/opus" => "opus",
        "audio/ogg" => "ogg",
        "audio/mp4" => "m4a",
        "audio/aac" | "audio/aacp" => "aac",
        "audio/wav" => "wav",
        _ => "mp3",
    })
}

fn hint_ext_from_format(fmt: &str) -> Option<&'static str> {
    let head = fmt.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    match head.as_str() {
        "flac" => Some("flac"),
        "opus" => Some("opus"),
        "ogg" | "vorbis" => Some("ogg"),
        "m4a" | "alac" | "mp4" => Some("m4a"),
        "aac" => Some("aac"),
        "wav" => Some("wav"),
        "mp3" | "mpeg" => Some("mp3"),
        _ => None,
    }
}

fn tidal_client() -> &'static reqwest::blocking::Client {
    super::stream::blocking_client()
}

/// One song: its stream for the person's own account, written to a file in the songs' folder,
/// tagged (FLAC), then kept with the phone's songs.
async fn one(
    p: &Arc<Phone>,
    source: &str,
    t: &SourceTrack,
    meta: &Meta,
    cover: Option<Cover>,
    job: &str,
    expected_lineage: Option<&str>,
) -> Result<(), String> {
    let tid = t
        .url
        .strip_prefix(&format!("{source}:track:"))
        .ok_or("not a song of this service")?
        .to_string();
    let p2 = p.clone();
    let meta = meta.clone();
    let job = job.to_string();
    if let Some(lin) = expected_lineage {
        if super::media_servers::account_lineage(p, source) != lin {
            return Err("cancelled".into());
        }
    }
    // The service's answer for the person's own sign-in, read as a play reads it
    // (a Cancel ends the wait for the account's turn too)
    let (p4, this) = (p.clone(), job.clone());
    let stop = move || p4.downloads.cancelled(&this);
    let opened: Opener = if source == "tidal" {
        let sess = tidal::session(p).await.map_err(|e| e.message)?;
        let quality = pm_sources::tidal::full::quality_of(&tidal::state(p));
        Box::new(move || {
            pm_sources::readahead::with_saving_until(stop, || {
                let open = |q: &str| {
                    pm_sources::tidal::full::open_as(tidal_client(), &tidal::endpoints(&p2), &sess, q, &tid)
                        .map_err(|e| match e {
                            pm_sources::tidal::full::FullError::Mode(m)
                            | pm_sources::tidal::full::FullError::Track(m)
                            | pm_sources::tidal::full::FullError::PlayingElsewhere(m) => m,
                        })
                };
                let mut f = open(quality)?;
                // Hi-res sent in segments is an untaggable MP4: the song is asked again as a FLAC
                // file (tagged; what a file kept with the songs needs)
                if f.segments.is_some() && quality != "LOSSLESS" {
                    drop(f);
                    f = open("LOSSLESS")?;
                }
                Ok((f.reader, f.ext))
            })
        })
    } else if source == "qobuz" {
        let (app, sess) = qobuz::ready(p).map_err(|e| e.message)?;
        let format = pm_sources::qobuz::format_id(&qobuz::state(p));
        let store = p.store.clone();
        Box::new(move || {
            // (in the account's turn, as a play: one fetch of an account at a time)
            let resp = pm_sources::download::qobuz_file_in_turn(
                tidal_client(),
                &pm_sources::qobuz::gate_account(&sess),
                stop,
                || {
                    pm_sources::qobuz::file_url_blocking(
                        store.as_ref(),
                        tidal_client(),
                        app,
                        &sess.token,
                        &tid,
                        format,
                    )
                    .map_err(|e| match e {
                        pm_sources::qobuz::StreamError::Ended(e) => {
                            qobuz::mark_ended(&p2, &e);
                            e.to_string()
                        }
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
            Ok((Box::new(resp) as Box<dyn std::io::Read + Send>, ext))
        })
    } else if source == "archive" {
        let (item_id, file) = pm_sources::archive::parse_track_token(&tid)
            .ok_or_else(|| "bad Internet Archive track".to_string())?;
        let base = p.archive_base.read().unwrap().clone();
        let url = pm_sources::archive::stream_url(&base, &item_id, &file);
        pm_sources::guarded::parse_public_http_url(&url, &p.test_origins).map_err(|e| e.message)?;
        let ext_hint = std::path::Path::new(&file)
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase);
        let p_dl = p.clone();
        Box::new(move || {
            if stop() {
                return Err("cancelled".into());
            }
            let resp = p_dl
                .guarded_blocking_client()
                .get(&url)
                .send()
                .map_err(|e| format!("Internet Archive: {}", e.without_url()))?;
            if !resp.status().is_success() {
                return Err(format!("Internet Archive answered {}", resp.status()));
            }
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok());
            let ext = download_ext_from(ct, ext_hint.as_deref(), "Internet Archive")?;
            Ok((Box::new(resp) as Box<dyn std::io::Read + Send>, ext))
        })
    } else if source == "podcasts" {
        let url = super::radio_podcasts::resolve_episode_url(p, &tid).map_err(|e| e.message)?;
        pm_sources::guarded::parse_public_http_url(&url, &p.test_origins).map_err(|e| e.message)?;
        let p_dl = p.clone();
        let ext_hint = url
            .split('?')
            .next()
            .and_then(|s| s.rsplit('/').next())
            .and_then(|s| s.rsplit('.').next())
            .map(str::to_ascii_lowercase);
        Box::new(move || {
            if stop() {
                return Err("cancelled".into());
            }
            let resp = p_dl
                .guarded_blocking_client()
                .get(&url)
                .send()
                .map_err(|e| format!("Podcasts: {}", e.without_url()))?;
            if !resp.status().is_success() {
                return Err(format!("Podcasts answered {}", resp.status()));
            }
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok());
            let ext = download_ext_from(ct, ext_hint.as_deref(), "Podcasts")?;
            Ok((Box::new(resp) as Box<dyn std::io::Read + Send>, ext))
        })
    } else if source == "subsonic" {
        let srv = super::media_servers::require_subsonic(p).map_err(|e| e.message)?;
        pm_sources::opensubsonic::valid_id(&tid).map_err(|e| e.message)?;
        let url = pm_sources::opensubsonic::signed_url(&srv, "stream", &[("id", &tid), ("format", "raw")])
            .map_err(|e| e.to_string())?;
        let signed_q = url.query().map(str::to_string).unwrap_or_default();
        let hint = hint_ext_from_format(&t.format);
        let p_dl = p.clone();
        let lin_dl = expected_lineage.map(str::to_string);
        Box::new(move || {
            if stop() {
                return Err("cancelled".into());
            }
            let client =
                super::media_servers::blocking_http_client(&p_dl, "subsonic", &srv.url, lin_dl.as_deref())
                    .map_err(|e| e.message)?;
            let (resp, ext, _) = super::stream::open_http_blocking_with_client(
                &client,
                url.as_str(),
                &[],
                hint,
                "your Subsonic server",
                &[&signed_q, &srv.password],
            )
            .map_err(|f| match f {
                super::stream::Fetch::Failed(_, m) => m,
                _ => "your Subsonic server download failed".into(),
            })?;
            Ok((Box::new(resp) as Box<dyn std::io::Read + Send>, ext))
        })
    } else if source == "jellyfin" {
        let srv = super::media_servers::require_jellyfin(p).map_err(|e| e.message)?;
        pm_sources::jellyfin::valid_id(&tid).map_err(|e| e.message)?;
        let url = pm_sources::jellyfin::stream_url(&srv, &tid);
        let auth = pm_sources::jellyfin::auth_header(&srv.device_id, Some(&srv.token));
        let hint = hint_ext_from_format(&t.format);
        let p_dl = p.clone();
        let lin_dl = expected_lineage.map(str::to_string);
        Box::new(move || {
            if stop() {
                return Err("cancelled".into());
            }
            let client =
                super::media_servers::blocking_http_client(&p_dl, "jellyfin", &srv.url, lin_dl.as_deref())
                    .map_err(|e| e.message)?;
            let (resp, ext, _) = super::stream::open_http_blocking_with_client(
                &client,
                &url,
                &[("Authorization", auth.as_str())],
                hint,
                "Jellyfin",
                &[&srv.token],
            )
            .map_err(|f| match f {
                super::stream::Fetch::Failed(_, m) => m,
                _ => "Jellyfin download failed".into(),
            })?;
            Ok((Box::new(resp) as Box<dyn std::io::Read + Send>, ext))
        })
    } else if source == "plex" {
        let srv = super::media_servers::require_plex(p).map_err(|e| e.message)?;
        let cid = super::media_servers::plex_client_id(p);
        let plex_http = super::media_servers::plex_async_client(p, &srv).map_err(|e| e.message)?;
        let url = pm_sources::plex::track_part_url(&plex_http, &cid, &srv, &tid)
            .await
            .map_err(|e| e.message)?;
        let allow = p.test_origins.clone();
        let hint = hint_ext_from_format(&t.format);
        let p_dl = p.clone();
        let lin_dl = expected_lineage.map(str::to_string);
        Box::new(move || {
            if stop() {
                return Err("cancelled".into());
            }
            let plex_headers = [
                ("X-Plex-Product", pm_sources::plex::PRODUCT),
                ("X-Plex-Version", env!("CARGO_PKG_VERSION")),
                ("X-Plex-Client-Identifier", cid.as_str()),
                ("X-Plex-Token", srv.token.as_str()),
            ];
            let (resp, ext, _) = if !srv.owned {
                pm_sources::guarded::parse_shared_https_url(&url, &allow).map_err(|e| e.message)?;
                let shared_client = pm_sources::guarded::same_origin_blocking_client(
                    std::time::Duration::from_secs(120),
                    allow.clone(),
                );
                super::stream::open_http_blocking_with_client(
                    &shared_client,
                    &url,
                    &plex_headers,
                    hint,
                    "Plex",
                    &[&srv.token],
                )
            } else {
                let client =
                    super::media_servers::blocking_http_client(&p_dl, "plex", &srv.url, lin_dl.as_deref())
                        .map_err(|e| e.message)?;
                super::stream::open_http_blocking_with_client(
                    &client,
                    &url,
                    &plex_headers,
                    hint,
                    "Plex",
                    &[&srv.token],
                )
            }
            .map_err(|f| match f {
                super::stream::Fetch::Failed(_, m) => m,
                _ => "Plex download failed".into(),
            })?;
            Ok((Box::new(resp) as Box<dyn std::io::Read + Send>, ext))
        })
    } else {
        return Err("downloads are from TIDAL, Qobuz, Internet Archive, Podcasts or your own server".into());
    };
    let fallback_duration_ms = t.duration_ms.filter(|&d| d > 0);
    let p3 = p.clone();
    tokio::task::spawn_blocking(move || {
        // (whatever ended it: a song left by a Cancel is not one that failed)
        let left = |e: String| {
            if p3.downloads.cancelled(&job) {
                "cancelled".to_string()
            } else {
                e
            }
        };
        let (mut reader, ext) = match opened() {
            Ok(v) => v,
            Err(e) => return Err(left(e)),
        };
        let dir = p3.songs().dir().to_path_buf();
        // (a hi-res album song is up to a few hundred MB: room for one is asked first)
        if !p3.songs().room_for(500 << 20) {
            return Err("there isn't room on this phone for more songs".into());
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
        let name = download::file_name(&named, ext);
        let part = dir.join(format!("dl-{}.part", new_id()));
        let keep_on = || !p3.downloads.cancelled(&job);
        if let Err(e) = download::write_new(&mut reader, &part, &keep_on, &|_| {}) {
            return Err(left(e));
        }
        // A song whose tags can't be written is not kept (a damaged file never joins the songs)
        if let Err(e) = download::tag(&part, ext, &meta, cover.as_ref()) {
            let _ = std::fs::remove_file(&part);
            return Err(e);
        }
        let r = p3
            .songs()
            .store_with_duration(&part, &name, fallback_duration_ms)
            .map(|_| ());
        let _ = std::fs::remove_file(&part);
        r
    })
    .await
    .map_err(|e| e.to_string())?
}
