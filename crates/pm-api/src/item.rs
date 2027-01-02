//! One item page per kind (song, album, artist) for every source
//! (docs/ux/08-item-page.md): the library, a streaming service, or a link
//! only Pubky knows. Whatever the source, the answer has the same sections:
//! hero, songs (and albums for artists), versions, On Pubky, About, plus the
//! playback answer and the target that tags, ratings and bookmarks attach to.

use crate::discover::{page_id, url_of_page};
use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, State};
use axum::Json;
use pm_model::{MusicUri, Track, TrackId};
use std::sync::Arc;

/// `GET /v1/item/{kind}/{id}`. A page is one instance (the library file, the TIDAL track…);
/// the same recording elsewhere is `also_on`, other recordings are `versions`
/// (STEWARD-UX-INSTANCES items 1 and 2).
pub(crate) async fn page(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<crate::accounts::Caller>,
    Path((kind, id)): Path<(String, String)>,
    axum::extract::Query(q): axum::extract::Query<LangQuery>,
    headers: axum::http::HeaderMap,
) -> ApiResult<ItemPage> {
    if !matches!(kind.as_str(), "song" | "album" | "artist") {
        return Err(ApiError::bad_request("kind is song, album or artist"));
    }
    let id = own_page_id(&kind, id);
    let lang = crate::about::language(q.lang.as_deref(), &headers);
    let refresh = q.refresh == Some(1);
    let mut pg = raw_page(&s, &kind, &id, &lang, refresh).await?;
    // An artist or album is one page, whichever of its sources it was opened from
    let joined = crate::one_page::join(&s, &mut pg, &lang, refresh, q.from.as_deref()).await?;
    // A generic id (`isrc-…`, `mb-…`) is the item's global page: platform-neutral, every source
    // a row (the library's copy too), tags on the item's own id (STEWARD-UX-INSTANCES item 8)
    if !joined && (id.starts_with("isrc-") || id.starts_with("mb-")) {
        let generic = url_of_page(&kind, &id);
        // What the generic page lacks (cover, album, title) comes from the best source
        if pg.image.is_none() || pg.title.is_none() || (kind == "song" && pg.album.is_none()) {
            if let Some((pid, url)) = best_instance(&s, &pg).filter(|(pid, _)| !pid.starts_with("lib-")) {
                let inst = external(&s, &kind, &pid, &url, refresh).await;
                pg.image = pg.image.take().or(inst.image);
                pg.title = pg.title.take().or(inst.title);
                pg.artist = pg.artist.take().or(inst.artist);
                if pg.album.is_none() {
                    pg.album = inst.album;
                }
                pg.year = pg.year.or(inst.year);
                if pg.albums.is_empty() {
                    pg.albums = inst.albums;
                    // The instance's account, else what the page already knew (an error, kept)
                    pg.catalogue = inst.catalogue.or(pg.catalogue.take());
                }
                pg.versions.extend(inst.versions);
            }
        }
        if !pg.id.starts_with("lib-") {
            pg.target = serde_json::json!({ "uri": generic.clone().unwrap_or_default() });
        }
        pg.id = id.clone();
        pg.source = "All sources".into();
        pg.source_id = "global".into();
        pg.link = None;
        pg.song_uri = pg.song_uri.take().or(generic);
    }
    // A service's own track page: its ISRC ties it to the song, so the library copy and the
    // other services are "also on", not other versions. Also learn the track's ISRC when a
    // Pinakes card already named a song URI, so service-to-service ISRC lookups and rows work.
    if kind == "song" {
        if let Some((link, svc, n)) = own_service_track(&id) {
            let need_isrc = pg.song_uri.is_none() || {
                let lib = s.library.lock().expect("library poisoned");
                crate::song_identity::cached_link_identity(&lib, &link)
                    .isrc
                    .is_none()
            };
            let isrc = if need_isrc {
                tokio::time::timeout(std::time::Duration::from_secs(2), service_isrc(&s, svc, &n))
                    .await
                    .ok()
                    .flatten()
            } else {
                None
            };
            if let Some(isrc) = isrc {
                if pg.song_uri.is_none() {
                    let song = song_of_isrc(&s, &link, &isrc).await;
                    let generic = page_id(&song);
                    pg.song_uri = Some(song);
                    if let Ok(g) = raw_page(&s, &kind, &generic, &lang, false).await {
                        if let Some(n) = g.id.strip_prefix("lib-") {
                            pg.versions.push(Version {
                                page: None,
                                source: "library".into(),
                                id: n.into(),
                                label: g
                                    .plays_from
                                    .as_ref()
                                    .map(|p| p.label.clone())
                                    .unwrap_or_else(|| "Your library".into()),
                                url: String::new(),
                                uri: Some(format!("track:{n}")),
                                ..Default::default()
                            });
                        }
                        pg.versions.extend(g.versions);
                        if pg.on_pubky.is_none() {
                            pg.on_pubky = g.on_pubky;
                        }
                    }
                } else {
                    crate::song_identity::save_link_identity(
                        &s.library.lock().expect("library poisoned"),
                        &link,
                        Some(&isrc),
                        None,
                        None,
                    );
                }
            }
            crate::song_sources::add_to_page(&s, &mut pg, Some(&link)).await;
        } else {
            crate::song_sources::add_to_page(&s, &mut pg, None).await;
        }
    }
    let order = crate::play_from::global_order(&s.library.lock().expect("library poisoned"));
    // Sources switched off on Sources are not offered anywhere on the page
    pg.versions.retain(|v| s.source_enabled(&v.source));
    split_sources(&mut pg, &order);
    if joined {
        crate::one_page::leave_out_joined(&mut pg);
    }
    if kind == "song" {
        decide_play(&s, &mut pg).await;
    }
    // The album the page's own service named with the song
    if kind == "song" && pg.albums.is_empty() {
        let named = pg
            .album
            .as_ref()
            .and_then(|a| Some((a.name.clone(), a.id.clone()?)));
        if let Some((title, aid)) = named.filter(|(_, aid)| !aid.starts_with("lib-")) {
            pg.albums.push(ItemAlbum {
                page: url_of_page("album", &aid).unwrap_or_default(),
                id: aid,
                title,
                year: pg.year,
                image: pg.image.clone(),
                upc: None,
                release: Default::default(),
            });
        }
    }
    // A song's album when nothing else knew it: from the page's own service, then from the same
    // recording on another service (Deezer answers without a sign-in)
    if kind == "song" && pg.albums.is_empty() {
        let mut tries: Vec<String> = vec![pg.id.clone()];
        tries.extend(pg.also_on.iter().filter_map(|v| v.page.clone()));
        for pid in tries {
            let Some((svc, n)) = pid
                .split_once('-')
                .filter(|(svc, _)| matches!(*svc, "tidal" | "deezer" | "spotify"))
            else {
                continue;
            };
            let fut = async {
                match svc {
                    "deezer" => crate::deezer::track_album(&s, n).await,
                    "spotify" => crate::spotify::track_album(&s, n).await,
                    _ => crate::tidal::track_album(&s, n).await,
                }
            };
            if let Ok(Some((title, url, image, year))) =
                tokio::time::timeout(std::time::Duration::from_secs(2), fut).await
            {
                let aid = page_id(&url);
                // TIDAL names the album without its cover: the song's own is that cover, when the
                // page is that very song's (another service's album may have another one)
                let image = image.or_else(|| (pid == pg.id).then(|| pg.image.clone()).flatten());
                if pg.album.is_none() {
                    pg.album = Some(PageLink {
                        name: title.clone(),
                        id: Some(aid.clone()),
                    });
                }
                if pg.year.is_none() {
                    pg.year = year;
                }
                pg.albums.push(ItemAlbum {
                    id: aid,
                    title,
                    year,
                    image,
                    page: url,
                    upc: None,
                    release: Default::default(),
                });
                break;
            }
        }
    }
    if kind == "song" {
        pg.versions = other_recordings(&s, &pg);
    }
    let who = if c.role == crate::accounts::Role::Owner {
        ""
    } else {
        c.key.as_deref().unwrap_or("other")
    };
    crate::suggested_tags::mark_wanted_from_page(&s, who, &pg);
    let lib_lock = s.library.clone();
    let pg_for_tags = pg.clone();
    pg.suggested_tags = tokio::task::spawn_blocking(move || {
        let lib = lib_lock.lock().expect("library poisoned");
        crate::suggested_tags::suggested_for_page(&lib, &pg_for_tags)
    })
    .await
    .unwrap_or_default();
    Ok(Json(pg))
}

/// `?lang=`: the reader's language for Wikipedia (the browser's), else Accept-Language.
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct LangQuery {
    #[serde(default)]
    pub lang: Option<String>,
    /// `1`: the page's Retry: fetch the service's lists again instead of what is cached.
    #[serde(default)]
    pub refresh: Option<u8>,
    /// An album's songs from this one of its sources (`library`, `tidal`, `qobuz`) instead of the
    /// first in the play order.
    #[serde(default)]
    pub from: Option<String>,
}

pub(crate) async fn raw_page(
    s: &Arc<NodeState>,
    kind: &str,
    id: &str,
    lang: &str,
    refresh: bool,
) -> Result<ItemPage, ApiError> {
    if let Some(n) = id.strip_prefix("lib-") {
        let n: i64 = n
            .parse()
            .map_err(|_| ApiError::bad_request("lib- ids are numbers"))?;
        return match kind {
            "song" => library_song(s, n, lang).await,
            "album" => library_album(s, n, lang).await,
            _ => library_artist(s, n, lang).await,
        };
    }
    let url = url_of_page(kind, id).ok_or_else(|| ApiError::bad_request("unknown page id"))?;
    // A song the library owns (by its canonical identity) is the library's page.
    if kind == "song" {
        // (a library song with no identity yet, as a tag page's row names it)
        if let Some(n) = url.strip_prefix("track:").and_then(|n| n.parse::<i64>().ok()) {
            return library_song(s, n, lang).await;
        }
        if let Ok(u) = MusicUri::parse(&url) {
            let owned = {
                let lib = s.library.lock().expect("library poisoned");
                lib.tracks_by_canonical(&u)
                    .ok()
                    .and_then(|v| v.into_iter().next())
                    .or_else(|| match &u {
                        MusicUri::Isrc { isrc } => {
                            lib.tracks_by_isrc(&isrc.to_string()).ok()?.into_iter().next()
                        }
                        _ => None,
                    })
            };
            if let Some(t) = owned.and_then(|t| t.id) {
                return library_song(s, t.0, lang).await;
            }
        }
    }
    Ok(external(s, kind, id, &url, refresh).await)
}

/// The service's own track a song page is about, on the services that say a song's ISRC: its link,
/// the service and the id. (Qobuz's pages are named by their link: `u-…`.)
fn own_service_track(id: &str) -> Option<(String, &'static str, String)> {
    let link = url_of_page("song", id)?;
    let (svc, kind, n) = pm_sources::pages::service_item(&link)?;
    (kind == "track" && matches!(svc, "tidal" | "qobuz" | "deezer" | "spotify")).then_some((link, svc, n))
}

/// The song a service's track is, by the track's ISRC: the MusicBrainz recording when the ISRC
/// names exactly one, else the ISRC itself. MusicBrainz is waited for only a moment; a later
/// answer is there for the next look.
async fn song_of_isrc(s: &Arc<NodeState>, link: &str, isrc: &str) -> String {
    crate::song_identity::save_link_identity(
        &s.library.lock().expect("library poisoned"),
        link,
        Some(isrc),
        None,
        None,
    );
    let by_isrc = format!("https://musicbrainz.org/isrc/{isrc}");
    let song = crate::song_identity::resolve_save_target(s, &by_isrc).await.url;
    if song == by_isrc {
        crate::song_identity::schedule_missing(s, vec![link.to_string()], false);
    }
    song
}

/// The ISRC of a service's track (kept once known: it does not change).
pub(crate) async fn service_isrc(s: &NodeState, svc: &str, id: &str) -> Option<String> {
    let key = format!("isrc.of.{svc}.{id}");
    if let Some(v) = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(&key)
        .ok()
        .flatten()
        .filter(|v| !v.is_empty())
    {
        return Some(v);
    }
    let found = match svc {
        "deezer" => crate::deezer::track_isrc(s, id).await,
        "tidal" => match crate::tidal::track_isrc(s, id).await {
            Some(i) => Some(i),
            None => crate::tidal_unofficial::track_isrc(s, id).await,
        },
        "qobuz" => crate::qobuz::node_track_isrc(s, id).await,
        "spotify" => crate::spotify::track_isrc(s, id).await,
        _ => None,
    }
    .and_then(|i| pm_model::Isrc::parse(&i).ok())
    .map(|i| i.to_string());
    if let Some(i) = &found {
        let _ = s.library.lock().expect("library poisoned").set_setting(&key, i);
    }
    found
}

/// Detail + validated ISRC for a service track, caching any discovered ISRC for good.
pub(crate) async fn service_track_detail(
    s: &NodeState,
    svc: &str,
    id: &str,
) -> Option<(pm_sources::types::SourceItem, Option<String>)> {
    let found = match svc {
        "tidal" => match crate::tidal::track_detail(s, id).await {
            Some(d) => Some(d),
            None => crate::tidal_unofficial::track_detail(s, id).await,
        },
        "qobuz" => crate::qobuz::node_track_detail(s, id).await,
        _ => None,
    }?;
    let isrc = found
        .1
        .as_deref()
        .and_then(|i| pm_model::Isrc::parse(i).ok())
        .map(|i| i.to_string());
    if let Some(i) = &isrc {
        let key = format!("isrc.of.{svc}.{id}");
        let _ = s.library.lock().expect("library poisoned").set_setting(&key, i);
    }
    Some((found.0, isrc))
}

/// "Prefer full tracks from another source": a page whose own source only has a preview plays
/// the full track from the play-from order instead (off by default).
pub const PREFER_FULL_KEY: &str = "play.prefer_full";

/// An address kept from before links were cleaned (`u-<link with ?si=…>`) opens the item's own page:
/// one page, one place for its tags and notes. (One of another kind stays as it is: an album's link
/// is not the song of that number.)
fn own_page_id(kind: &str, id: String) -> String {
    let Some(url) = id.strip_prefix("u-").and_then(|_| url_of_page(kind, &id)) else {
        return id;
    };
    match pm_sources::pages::service_item(&url) {
        Some((_, k, _)) if k == kind || (k == "track" && kind == "song") => page_id(&url),
        _ => id,
    }
}

/// The service and the track a song page's id names (a YouTube Music page's id is its link).
fn page_service_track(id: &str) -> Option<(String, String)> {
    match id.split_once('-')? {
        ("u", _) => {
            let v = crate::discover::youtube_video_id(&url_of_page("song", id)?)?;
            Some(("youtube".into(), v))
        }
        (svc, n) => Some((svc.into(), n.into())),
    }
}

/// What Play does on a song page, decided once: the page's own source whenever it can play
/// anything (previews included), else the play-from order with the reason. The page's song row
/// and its eyebrow (`plays_from`, `plays_note`) both come from here, so they can't disagree
/// (STEWARD-UX-INSTANCES item 9).
async fn decide_play(s: &Arc<NodeState>, pg: &mut ItemPage) {
    let Some((svc, n)) = page_service_track(&pg.id) else {
        return;
    };
    if !matches!(
        svc.as_str(),
        "tidal" | "deezer" | "spotify" | "jamendo" | "youtube"
    ) {
        return;
    }
    let acc = crate::discover::service_access(s);
    let a = crate::discover::access(&acc, &svc);
    use crate::discover::Access;
    let own: Result<(String, &'static str), String> = match svc.as_str() {
        "deezer" => match tokio::time::timeout(
            std::time::Duration::from_secs(3),
            crate::deezer::track_playable(s, &n),
        )
        .await
        {
            Ok(Ok(())) => Ok((crate::deezer::track_uri(&n), "preview")),
            Ok(Err(why)) => Err(why),
            Err(_) => Err("Deezer didn't answer in time".into()),
        },
        "tidal" => match a {
            Access::Full => Ok((crate::tidal::track_uri(&n), "full")),
            Access::Preview => Ok((crate::tidal::track_uri(&n), "preview")),
            _ => Err("TIDAL isn't connected on this node".into()),
        },
        "jamendo" => Ok((crate::jamendo::track_uri(&n), "full")),
        // YouTube's own player, in This browser only (official mode); every zone through yt-dlp
        // when the owner switched that on (unofficial)
        "youtube" => {
            if s.source_enabled(crate::youtube::SOURCE_ID) {
                Ok((
                    format!("{}{n}", crate::youtube::VIDEO_URI_PREFIX),
                    if crate::ytdlp::zones_on(s) {
                        "full"
                    } else {
                        "browser"
                    },
                ))
            } else {
                Err("YouTube is turned off in Settings › Music services".into())
            }
        }
        _ => Err(match a {
            Access::External => "Spotify plays only on a Spotify Connect device".into(),
            _ => "Spotify sends no audio to other apps".into(),
        }),
    };
    let prefer_full = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(PREFER_FULL_KEY)
        .ok()
        .flatten()
        .is_some_and(|v| v == "1");
    let fallback = pg.plays_from.clone().filter(|p| p.service != svc);
    let fallback_full = fallback.as_ref().is_some_and(|p| p.mode == "full");
    match own {
        // A source that plays everywhere wins over YouTube, which plays only in This browser
        Ok((uri, mode))
            if !(prefer_full && mode == "preview" && fallback_full)
                && !(mode == "browser" && fallback.is_some()) =>
        {
            pg.plays_from = Some(PlaysFrom {
                service: svc.clone(),
                kind: "track".into(),
                id: format!("track:{n}"),
                label: if mode == "preview" {
                    format!("{} · 30 s preview", crate::discover::service_title(&svc))
                } else if mode == "browser" {
                    format!("{} · in this browser", crate::discover::service_title(&svc))
                } else {
                    crate::discover::service_title(&svc)
                },
                url: pg.link.clone(),
                mode: mode.into(),
            });
            if let Some(first) = pg.songs.first_mut() {
                first.uri = Some(uri);
                first.track_id = None;
            }
        }
        own => {
            pg.plays_note = Some(match own {
                Err(why) => why,
                Ok((_, "browser")) => "YouTube plays only in This browser, so another source plays it".into(),
                Ok(_) => "you prefer full tracks from another source".into(),
            });
            // The song row plays what the eyebrow says
            if let (Some(p), Some(first)) = (fallback.as_ref(), pg.songs.first_mut()) {
                let id = p.id.strip_prefix("track:").unwrap_or(&p.id).to_string();
                match p.service.as_str() {
                    "library" => {
                        first.track_id = id.parse().ok();
                        first.uri = None;
                    }
                    "tidal" => first.uri = Some(crate::tidal::track_uri(&id)),
                    "qobuz" => first.uri = Some(crate::qobuz::track_uri(&id)),
                    "deezer" => first.uri = Some(crate::deezer::track_uri(&id)),
                    "jamendo" => first.uri = Some(crate::jamendo::track_uri(&id)),
                    _ => {}
                }
            }
        }
    }
}

/// A version's own page id on a page of `kind`.
fn page_of(kind: &str, v: &Version) -> Option<String> {
    if v.source == "library" {
        if let Some(n) = v.uri.as_deref().and_then(|u| u.strip_prefix("track:")) {
            return (kind == "song").then(|| format!("lib-{n}"));
        }
        return (kind != "song" && !v.id.is_empty()).then(|| format!("lib-{}", v.id));
    }
    v.url.starts_with("http").then(|| page_id(&v.url))
}

/// MusicBrainz describes a recording; it plays nothing (it shows under About instead).
fn is_metadata(v: &Version) -> bool {
    v.source == "musicbrainz" || v.url.contains("://musicbrainz.org/")
}

/// One entry per source: a service once, the library once per file, other links once per URL.
fn source_key(v: &Version) -> String {
    match v.source.as_str() {
        "library" => format!("library:{}", v.uri.as_deref().unwrap_or(&v.id)),
        "tidal" | "deezer" | "spotify" => v.source.clone(),
        _ => v.url.trim_end_matches('/').to_string(),
    }
}

/// Where a generic song page should open: the first source in the play-from order that has the
/// song and can play it here (the library, or a connected service), else none (stay generic).
fn best_instance(s: &NodeState, pg: &ItemPage) -> Option<(String, String)> {
    let order = crate::play_from::global_order(&s.library.lock().expect("library poisoned"));
    let acc = crate::discover::service_access(s);
    let usable = |svc: &str| {
        svc == "library"
            || matches!(
                crate::discover::access(&acc, svc),
                crate::discover::Access::Full | crate::discover::Access::External
            )
    };
    let mut here: Vec<(usize, String, String)> = pg
        .versions
        .iter()
        .filter(|v| !is_metadata(v) && !v.maybe && usable(&v.source))
        .filter_map(|v| {
            let pos = order.iter().position(|o| *o == v.source)?;
            Some((pos, page_of(&pg.kind, v)?, v.url.clone()))
        })
        .collect();
    // The library page itself counts when the page is the library's
    if pg.id.starts_with("lib-") {
        here.push((
            order.iter().position(|o| o == "library").unwrap_or(0),
            pg.id.clone(),
            String::new(),
        ));
    }
    here.sort_by_key(|(p, _, _)| *p);
    here.into_iter().next().map(|(_, id, url)| (id, url))
}

/// Turn the page's list of sources into `also_on`: the same recording elsewhere, one per source,
/// in the play-from order, each with its own page; never this page itself or MusicBrainz.
fn split_sources(pg: &mut ItemPage, order: &[String]) {
    let mut all = std::mem::take(&mut pg.versions);
    for v in &mut all {
        v.page = page_of(&pg.kind, v);
    }
    let mut seen = std::collections::HashSet::new();
    // This page's own source first, so a second entry of it is not listed as elsewhere
    if let Some(me) = all.iter().find(|v| v.page.as_deref() == Some(pg.id.as_str())) {
        seen.insert(source_key(me));
    }
    let mut also: Vec<Version> = all
        .into_iter()
        .filter(|v| !is_metadata(v) && v.page.as_deref() != Some(pg.id.as_str()))
        .filter(|v| seen.insert(source_key(v)))
        .collect();
    // (the probable ones after the sure ones, and never a second link of a service)
    let sure: std::collections::HashSet<String> = also
        .iter()
        .filter(|v| !v.maybe)
        .map(|v| v.source.clone())
        .collect();
    also.retain(|v| !v.maybe || !sure.contains(&v.source));
    also.sort_by_key(|v| {
        (
            v.maybe,
            order.iter().position(|o| *o == v.source).unwrap_or(usize::MAX),
        )
    });
    pg.open_on = also
        .iter()
        .filter(|v| v.url.starts_with("http") && !v.maybe)
        .cloned()
        .collect();
    pg.also_on = also;
}

/// Other recordings of a song in the library: the same title and artist, another recording
/// (a live take, a remaster, another release's edit).
fn other_recordings(s: &NodeState, pg: &ItemPage) -> Vec<Version> {
    let (Some(title), Some(artist)) = (pg.title.as_deref(), pg.artist.as_ref()) else {
        return Vec::new();
    };
    let norm = |x: &str| {
        x.to_lowercase()
            .chars()
            .filter(|c| c.is_alphanumeric())
            .collect::<String>()
    };
    let (t0, a0) = (norm(title), norm(&artist.name));
    if t0.is_empty() {
        return Vec::new();
    }
    let same_here: std::collections::HashSet<String> = pg
        .also_on
        .iter()
        .filter_map(|v| v.uri.clone())
        .chain(pg.id.strip_prefix("lib-").map(|n| format!("track:{n}")))
        .collect();
    let lib = s.library.lock().expect("library poisoned");
    let Ok(hits) = lib.search_tracks(title, 50) else {
        return Vec::new();
    };
    let mine = pg.uri.clone();
    hits.into_iter()
        .filter(|t| norm(&t.title) == t0 || norm(&t.title).starts_with(&t0))
        .filter(|t| {
            t.artists.iter().any(|a| norm(&a.name) == a0)
                || a0.contains(&norm(
                    &t.artists.first().map(|a| a.name.clone()).unwrap_or_default(),
                ))
        })
        .filter(|t| {
            let uri = format!("track:{}", t.id.map(|i| i.0).unwrap_or_default());
            !same_here.contains(&uri)
                && (mine.is_none() || t.canonical.as_ref().map(|(u, _)| u.to_url()) != mine)
        })
        .filter_map(|t| {
            let n = t.id?.0;
            let album = t.album.as_ref().map(|a| a.title.clone()).unwrap_or_default();
            Some(Version {
                page: Some(format!("lib-{n}")),
                source: "library".into(),
                id: n.to_string(),
                label: if album.is_empty() {
                    format!("{} · {}", t.title, t.file.format)
                } else {
                    format!("{} · {album} · {}", t.title, t.file.format)
                },
                url: String::new(),
                uri: Some(format!("track:{n}")),
                ..Default::default()
            })
        })
        .take(12)
        .collect()
}

/// What an item page shows after its main part (related items, an artist's concerts), asked
/// separately so the page never waits on it: `{related, concerts, similar, collections?}`.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct ItemExtras {
    pub related: Vec<DiscoverItem>,
    pub concerts: Vec<DiscoverItem>,
    /// The library's own "Similar": songs, albums or artists (as the page is) sharing genres
    /// with this one, then the same artist's; playable, best first. Works offline.
    #[serde(default)]
    pub similar: Vec<crate::search::SearchHit>,
    /// The public collections on Pubky that hold this item (from Pinakes; absent while Pinakes
    /// doesn't list them, or the page has no link). Never anything about bookmarks: those are
    /// private, and the page shows only the owner's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collections: Option<InCollections>,
}

/// "In collections": how many public collections hold the item, and the first few (the owner's
/// own first), each opening as a shared collection.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct InCollections {
    pub count: u64,
    pub items: Vec<CollectionItem>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct CollectionItem {
    /// The collection post's `pubky://` URI.
    pub uri: String,
    /// Its author (z32) and post id: the shared-collection page (`/shared/{user}/{id}`).
    pub author: String,
    pub id: String,
    /// The collection's name, read from the author's homeserver when it answered in time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The owner's own collection.
    pub mine: bool,
}

/// How many collections the row names (the count says the rest).
const IN_COLLECTIONS_SHOWN: usize = 3;

/// Each outside call gets this long; what is not ready is left out.
const EXTRAS_BUDGET: std::time::Duration = std::time::Duration::from_millis(1500);

/// `GET /v1/item/{kind}/{id}/extras`.
pub(crate) async fn page_extras(
    State(s): State<Arc<NodeState>>,
    Path((kind, id)): Path<(String, String)>,
    axum::extract::Query(q): axum::extract::Query<LangQuery>,
    headers: axum::http::HeaderMap,
) -> ApiResult<ItemExtras> {
    let id = own_page_id(&kind, id);
    let lang = crate::about::language(q.lang.as_deref(), &headers);
    // The facts extras need (the canonical uri, the artist's MusicBrainz id) come from the page,
    // which is cached by now
    let pg = if let Some(n) = id.strip_prefix("lib-") {
        let n: i64 = n
            .parse()
            .map_err(|_| ApiError::bad_request("lib- ids are numbers"))?;
        match kind.as_str() {
            "song" => library_song(&s, n, &lang).await,
            "album" => library_album(&s, n, &lang).await,
            _ => library_artist(&s, n, &lang).await,
        }?
    } else {
        let url = url_of_page(&kind, &id).ok_or_else(|| ApiError::bad_request("unknown page id"))?;
        external(&s, &kind, &id, &url, false).await
    };
    let mut pg = pg;
    // Library reads (up to a few hundred songs): off the async workers
    let similar = {
        let (s2, pg2) = (s.clone(), pg.clone());
        tokio::task::spawn_blocking(move || {
            let lib = s2.library.lock().expect("library poisoned");
            library_similar(&lib, &pg2)
        })
        .await
        .unwrap_or_default()
    };
    let collections = extras(&s, &mut pg).await;
    Ok(Json(ItemExtras {
        related: pg.related,
        concerts: pg.concerts,
        similar,
        collections,
    }))
}

/// How many "Similar" items a page shows.
const SIMILAR_MAX: usize = 12;

/// The library's own "Similar" for a page: what shares the most genres with its songs (the
/// tags the files carry), then the same artist's songs or albums. A song page that isn't the
/// library's own finds its library copy through `also_on`.
pub(crate) fn library_similar(lib: &pm_library::Library, pg: &ItemPage) -> Vec<crate::search::SearchHit> {
    use crate::search::{album_hit, artist_hit, song_hit};
    let num = |k: &str| pg.target.get(k).and_then(serde_json::Value::as_i64);
    let library_copy = || {
        pg.also_on
            .iter()
            .filter_map(|v| v.uri.as_deref()?.strip_prefix("track:")?.parse::<i64>().ok())
            .next()
    };
    let seeds: Vec<pm_model::Track> = match pg.kind.as_str() {
        "song" => num("track_id")
            .or_else(library_copy)
            .and_then(|n| lib.get_track(pm_model::TrackId(n)).ok().flatten())
            .into_iter()
            .collect(),
        "album" => num("album_id")
            .and_then(|n| lib.album_tracks(n).ok())
            .unwrap_or_default(),
        "artist" => num("artist_id")
            .and_then(|n| lib.artist_tracks(n).ok())
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    // Every song of the page's own is left out; up to 200 of them say which genres to look for
    let own_ids: Vec<i64> = seeds.iter().filter_map(|t| t.id.map(|i| i.0)).collect();
    let seed_ids: Vec<i64> = own_ids.iter().copied().take(200).collect();
    if seed_ids.is_empty() {
        return Vec::new();
    }
    let alike: Vec<pm_model::Track> = lib
        .tracks_sharing_genres(&seed_ids, &own_ids, 200)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|n| lib.get_track(pm_model::TrackId(n)).ok().flatten())
        .collect();
    let seed_artists: Vec<i64> = seeds
        .iter()
        .flat_map(|t| t.artists.iter().filter_map(|a| a.id))
        .collect();
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    match pg.kind.as_str() {
        "song" => {
            let seed = &seeds[0];
            let same_title = |t: &pm_model::Track| t.title.eq_ignore_ascii_case(&seed.title);
            // the same artist's songs, after those that share genres
            let by_artist = seed_artists
                .first()
                .and_then(|a| lib.artist_tracks(*a).ok())
                .unwrap_or_default();
            for t in alike.iter().chain(by_artist.iter()) {
                if out.len() >= SIMILAR_MAX {
                    break;
                }
                if same_title(t) || !t.id.is_some_and(|i| seen.insert(i.0) && !seed_ids.contains(&i.0)) {
                    continue;
                }
                out.extend(song_hit(t));
            }
        }
        "album" => {
            let me = num("album_id");
            let by_artist = seed_artists
                .first()
                .and_then(|a| lib.artist_albums(*a).ok())
                .unwrap_or_default();
            let albums = alike.iter().filter_map(|t| t.album.clone()).chain(by_artist);
            for a in albums {
                if out.len() >= SIMILAR_MAX {
                    break;
                }
                if a.id.is_none() || a.id == me || !seen.insert(a.id.unwrap_or_default()) {
                    continue;
                }
                out.extend(album_hit(&a));
            }
        }
        _ => {
            let me = num("artist_id");
            // One read of the artists, not one per similar artist
            let artists: std::collections::HashMap<i64, pm_library::ArtistSummary> = lib
                .list_artists()
                .unwrap_or_default()
                .into_iter()
                .map(|a| (a.id, a))
                .collect();
            for id in alike.iter().filter_map(|t| t.artists.first().and_then(|a| a.id)) {
                if out.len() >= SIMILAR_MAX {
                    break;
                }
                if Some(id) == me || !seen.insert(id) {
                    continue;
                }
                if let Some(a) = artists.get(&id) {
                    out.push(artist_hit(a));
                }
            }
        }
    }
    out
}

/// Sections that appear once Pinakes ships them: related items (announced in
/// its `/v1/info` limits), an artist's upcoming concerts (events keyed by
/// performer) and the public collections holding the item (returned).
async fn extras(s: &Arc<NodeState>, pg: &mut ItemPage) -> Option<InCollections> {
    let d = s.discovery()?;
    let budget = EXTRAS_BUDGET;
    let acc = crate::discover::service_access(s);
    let to_items = |cards: Vec<pm_pubky::pinakes::Card>| -> Vec<DiscoverItem> {
        let lib = s.library.lock().expect("library poisoned");
        cards
            .iter()
            .filter(|c| c.is_ok())
            .map(|c| crate::discover::card_item(&acc, &lib, c))
            .collect()
    };
    // Related items when this Pinakes ships them (one probe, cached), then the page's card
    // once for both uses: the card counts the public collections that hold its link
    let wants_related = match &pg.uri {
        Some(_) => tokio::time::timeout(budget, crate::home::pinakes_has_related(s))
            .await
            .unwrap_or(false),
        None => false,
    };
    let card = match &pg.uri {
        Some(u) => tokio::time::timeout(budget, d.resource_for(u))
            .await
            .ok()
            .and_then(|r| r.ok().flatten())
            .map(|r| r.card),
        None => None,
    };
    let card_id = card.as_ref().map(|c| c.id.clone());
    // `Some(0)`: in no collection, no need to ask. `None` (a daemon that does not count
    // them): ask, and show nothing if the list is missing or empty
    let held_by = card.as_ref().and_then(|c| c.collections);
    let wants_collections = card.is_some() && held_by != Some(0);
    let related = async {
        if !wants_related {
            return None;
        }
        let q = pm_pubky::pinakes::SearchQuery {
            related: Some(card_id.clone()?),
            collapse: Some("group".into()),
            limit: Some(12),
            ..Default::default()
        };
        d.pinakes().search(&q).await.ok()
    };
    let mbid = if pg.kind == "artist" {
        let mbid = pg
            .uri
            .as_deref()
            .and_then(|u| u.strip_prefix("https://musicbrainz.org/artist/"))
            .map(str::to_string)
            .or_else(|| {
                pg.about
                    .iter()
                    .find(|f| {
                        f.href
                            .as_deref()
                            .is_some_and(|h| h.starts_with("https://musicbrainz.org/artist/"))
                    })
                    .map(|f| f.value.clone())
            });
        mbid
    } else {
        None
    };
    let concerts = async {
        let q = pm_pubky::pinakes::SearchQuery {
            key: Some(format!("mbid:{}", mbid?)),
            type_: Some("MusicEvent".into()),
            from: Some("now".into()),
            sort: Some("start".into()),
            limit: Some(6),
            ..Default::default()
        };
        d.pinakes().search(&q).await.ok()
    };
    // The owner's own collections come first (Pinakes sorts by the viewer) and are marked
    // Authors and Pinakes's `viewer` are the bare key (raw_key: also from a `pubky<z32>` form)
    let viewer = s.sync_handle().map(|h| crate::sync::raw_key(h.z32()).to_string());
    let collections = async {
        if !wants_collections {
            return None;
        }
        let page = d
            .pinakes()
            .resource_collections(card_id.as_deref()?, viewer.as_deref(), IN_COLLECTIONS_SHOWN)
            .await
            .ok()?;
        Some(in_collections(&page, held_by, viewer.as_deref())).filter(|c| !c.items.is_empty())
    };
    // All at once, each within the budget: what is not ready is left out
    let (related, concerts, collections) = tokio::join!(
        tokio::time::timeout(budget, related),
        tokio::time::timeout(budget, concerts),
        tokio::time::timeout(budget, collections)
    );
    if let Ok(Some(p)) = related {
        pg.related = to_items(p.items);
    }
    if let Ok(Some(p)) = concerts {
        pg.concerts = to_items(p.items);
    }
    let mut collections = collections.ok().flatten()?;
    // The names, from the authors' homeservers, in a budget of their own: the list is already in
    // hand, so a slow stranger's homeserver costs its name, not the row
    // (each name in its own time, so one slow homeserver doesn't cost the others' names)
    let names = futures_util::future::join_all(
        collections
            .items
            .iter()
            .map(|c| tokio::time::timeout(budget, crate::shared::collection_name(s, &c.author, &c.id))),
    )
    .await;
    for (c, name) in collections.items.iter_mut().zip(names) {
        c.name = name.ok().flatten();
    }
    Some(collections)
}

/// The "In collections" row from a Pinakes page: the lines that are public post links, the
/// viewer's own marked, and a count of the collections the node can open: the page's length
/// when it is the whole list (no next cursor), else the card's `collections` count (else a
/// page total an older daemon sent, else the page's length), less the lines that aren't
/// posts. Names come later.
fn in_collections(
    page: &pm_pubky::pinakes::CollectionsPage,
    held_by: Option<u64>,
    viewer: Option<&str>,
) -> InCollections {
    let posts: Vec<CollectionItem> = page
        .items
        .iter()
        .filter_map(|c| {
            let (author, id) = crate::shared::parse_post(&c.uri)?;
            Some(CollectionItem {
                mine: viewer == Some(author.as_str()),
                uri: c.uri.clone(),
                author,
                id,
                name: None,
            })
        })
        .collect();
    let dropped = (page.items.len() - posts.len()) as u64;
    let listed = page.items.len() as u64;
    // A page without a next cursor is the whole list: count it, whatever a cached card said
    let count = if page.cursor.is_none() {
        listed
    } else {
        held_by.or(page.total).unwrap_or(listed).max(listed)
    }
    .saturating_sub(dropped);
    InCollections {
        count,
        items: posts.into_iter().take(IN_COLLECTIONS_SHOWN).collect(),
    }
}

/// A library track's page id: its canonical identity when known.
pub(crate) fn track_page_id(t: &Track) -> String {
    match &t.canonical {
        Some((u, _)) => page_id(&u.to_url()),
        None => format!("lib-{}", t.id.map(|i| i.0).unwrap_or_default()),
    }
}

fn library_row(t: &Track) -> ItemTrack {
    ItemTrack {
        no: t.track_no,
        title: t.title.clone(),
        artist: Some(
            t.artists
                .iter()
                .map(|a| a.name.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        )
        .filter(|a| !a.is_empty()),
        duration_ms: t.duration_ms,
        uri: None,
        track_id: t.id.map(|i| i.0),
        page: None,
        image: t.album.as_ref().and_then(|a| a.id).map(cover),
        id: Some(track_page_id(t)),
        artist_id: t.artists.first().and_then(|a| a.id).map(|i| format!("lib-{i}")),
        album: t.album.as_ref().map(|a| a.title.clone()),
        album_id: t.album.as_ref().and_then(|a| a.id).map(|i| format!("lib-{i}")),
        versions: Vec::new(),
    }
}

/// [`library_row`] for a song kept in several copies: the row plays the best one and lists all.
fn song_row(s: &pm_library::Song) -> ItemTrack {
    ItemTrack {
        versions: s.versions.clone(),
        ..library_row(&s.track)
    }
}

fn cover(album_id: i64) -> String {
    format!("/v1/library/albums/{album_id}/cover")
}

fn mb_fact(label: &str, entity: &str, mbid: &str) -> Fact {
    Fact {
        label: label.into(),
        value: mbid.into(),
        kind: FactKind::Ref,
        href: Some(format!("https://musicbrainz.org/{entity}/{mbid}")),
    }
}

/// A reference (an id, a raw URL, a file): the Details at the foot of the page.
fn reference(label: &str, value: impl Into<String>) -> Fact {
    Fact {
        label: label.into(),
        value: value.into(),
        kind: FactKind::Ref,
        href: None,
    }
}

fn fact(label: &str, value: impl Into<String>) -> Fact {
    Fact {
        label: label.into(),
        value: value.into(),
        kind: FactKind::Fact,
        href: None,
    }
}

/// Service pages among versions (the "Open on" list).
fn open_on(versions: &[Version]) -> Vec<Version> {
    versions
        .iter()
        .filter(|v| v.url.starts_with("http"))
        .cloned()
        .collect()
}

async fn library_song(s: &Arc<NodeState>, n: i64, lang: &str) -> Result<ItemPage, ApiError> {
    let t = s
        .library
        .lock()
        .expect("library poisoned")
        .get_track(TrackId(n))?
        .ok_or_else(|| ApiError::not_found(format!("no track {n}")))?;
    let row = library_row(&t);
    let mut versions = vec![Version {
        page: None,
        source: "library".into(),
        id: n.to_string(),
        label: format!("Your library · {}", t.file.format),
        url: String::new(),
        uri: Some(format!("track:{n}")),
        ..Default::default()
    }];
    versions.extend(
        crate::track_versions(State(s.clone()), Path(n))
            .await
            .map(|j| j.0)
            .unwrap_or_default(),
    );
    let canonical = t.canonical.as_ref().map(|(u, _)| u.to_url());
    let on_pubky = match &canonical {
        Some(u) => crate::discover::on_pubky_for(s, u).await,
        None => None,
    };
    let mut about = vec![
        reference("Format", t.file.format.to_string()),
        reference("File", t.file.path.display().to_string()),
    ];
    // Where the file lives decides nothing else in the UI; the details say it (STEWARD-BUNDLED-HOMESERVER §7)
    if let Some(hs) = s.homeserver_files_dir() {
        about.push(reference(
            "Stored",
            if t.file.path.starts_with(hs) {
                "On your homeserver".to_string()
            } else {
                "In a folder this node plays in place".to_string()
            },
        ));
    }
    if let Some(g) = t.replaygain_track_gain_db {
        about.push(reference("ReplayGain", format!("{g:+.1} dB")));
    }
    if let Some(i) = &t.isrc {
        about.push(reference("ISRC", i.to_string()));
    }
    match &t.canonical {
        Some((MusicUri::Recording { mbid }, c)) => {
            about.push(mb_fact("MusicBrainz", "recording", &mbid.to_string()));
            about.push(reference("Identified by", c.label().replace('_', " ")));
        }
        Some((u, c)) => {
            about.push(Fact {
                label: "Identity".into(),
                value: u.to_url(),
                kind: FactKind::Ref,
                href: Some(u.to_url()),
            });
            about.push(reference("Identified by", c.label().replace('_', " ")));
        }
        None => about.push(reference("Identity", "not identified yet")),
    }
    // The work it records, and that work's Wikipedia article
    let recording = t.recording_mbid.or(match &t.canonical {
        Some((MusicUri::Recording { mbid }, _)) => Some(*mbid),
        _ => None,
    });
    let (more, about_pending) = match recording {
        Some(r) => crate::about::song(s, r, lang),
        None => (None, false),
    };
    let about_text = more.as_ref().and_then(|m| m.text.clone());
    if let Some(m) = more {
        about.extend(m.facts);
    }
    let albums = t
        .album
        .as_ref()
        .and_then(|a| {
            Some(ItemAlbum {
                id: format!("lib-{}", a.id?),
                title: a.title.clone(),
                year: a.year,
                image: a.id.map(cover),
                page: String::new(),
                upc: None,
                release: Default::default(),
            })
        })
        .into_iter()
        .collect();
    Ok(ItemPage {
        kind: "song".into(),
        id: format!("lib-{n}"),
        song_uri: canonical.clone(),
        uri: canonical,
        target: serde_json::json!({ "track_id": n }),
        title: Some(t.title.clone()),
        artist: t.artists.first().map(|a| PageLink {
            name: row.artist.clone().unwrap_or_else(|| a.name.clone()),
            id: a.id.map(|i| format!("lib-{i}")),
        }),
        album: t.album.as_ref().map(|a| PageLink {
            name: a.title.clone(),
            id: a.id.map(|i| format!("lib-{i}")),
        }),
        year: t.album.as_ref().and_then(|a| a.year),
        image: row.image.clone(),
        source: "Your library".into(),
        source_id: "library".into(),
        plays_from: Some(PlaysFrom {
            service: "library".into(),
            kind: "track".into(),
            id: n.to_string(),
            label: format!("Your library · {}", t.file.format),
            url: None,
            mode: "full".into(),
        }),
        connect: Vec::new(),
        reading: false,
        pending: false,
        total_ms: t.duration_ms.unwrap_or(0),
        songs: vec![row],
        albums,
        catalogue: None,
        open_on: open_on(&versions),
        versions,
        also_on: Vec::new(),
        joined: Vec::new(),
        opened_as: None,
        plays_note: None,
        unavailable: None,
        link: None,
        on_pubky,
        about,
        blurb: about_text.as_ref().map(|t| t.text.clone()),
        about_text,
        image_credit: None,
        about_pending,
        section: "tracks".into(),
        mb_match: None,
        related: Vec::new(),
        concerts: Vec::new(),
        suggested_tags: Vec::new(),
        ..Default::default()
    })
}

async fn library_album(s: &Arc<NodeState>, n: i64, lang: &str) -> Result<ItemPage, ApiError> {
    let (a, tracks, mb_match) = {
        let lib = s.library.lock().expect("library poisoned");
        let a = lib
            .get_album(n)?
            .ok_or_else(|| ApiError::not_found(format!("no album {n}")))?;
        (a, lib.album_songs(n)?, lib.album_match(n)?)
    };
    if mb_match.is_none() {
        crate::library_match::want_album(n);
    }
    let songs: Vec<ItemTrack> = tracks.iter().map(song_row).collect();
    let tracks: Vec<Track> = tracks.into_iter().map(|s| s.track).collect();
    let mut versions = vec![Version {
        page: None,
        source: "library".into(),
        id: n.to_string(),
        label: format!(
            "Your library{}",
            tracks
                .first()
                .map(|t| format!(" · {}", t.file.format))
                .unwrap_or_default()
        ),
        url: String::new(),
        uri: None,
        ..Default::default()
    }];
    versions.extend(
        crate::album_versions(State(s.clone()), Path(n))
            .await
            .map(|j| j.0)
            .unwrap_or_default(),
    );
    // The tags' ids first, as hearts and tags were saved on them; the lookup's group only when
    // the tags have neither
    let canonical = a
        .release_group_mbid
        .map(|m| format!("https://musicbrainz.org/release-group/{m}"))
        .or_else(|| {
            a.release_mbid
                .map(|m| format!("https://musicbrainz.org/release/{m}"))
        })
        .or_else(|| mb_match.map(|m| format!("https://musicbrainz.org/release-group/{}", m.mbid)));
    let on_pubky = match &canonical {
        Some(u) => crate::discover::on_pubky_for(s, u).await,
        None => None,
    };
    let mut about = Vec::new();
    about.push(reference("Songs", tracks.len().to_string()));
    if let Some(t) = tracks.first() {
        about.push(reference("Format", t.file.format.to_string()));
    }
    if let Some(m) = a.release_mbid {
        about.push(mb_fact("MusicBrainz release", "release", &m.to_string()));
    }
    if let Some(m) = mb_match {
        about.push(mb_fact(
            "MusicBrainz release group",
            "release-group",
            &m.mbid.to_string(),
        ));
    }
    if let Some(u) = &a.upc {
        about.push(reference("UPC", u.to_string()));
    }
    // Label, release date, the Wikipedia article and "Also on" by the release group
    let (more, about_pending) = match mb_match {
        Some(m) => crate::about::album(s, m.mbid, a.release_mbid, lang),
        None => (None, false),
    };
    let about_text = more.as_ref().and_then(|m| m.text.clone());
    // The library's year, unless the release group brings a release date (one of the two)
    let released = more
        .as_ref()
        .is_some_and(|m| m.facts.iter().any(|f| f.label == "Released"));
    if let (Some(y), false) = (a.year, released) {
        about.push(fact("Year", y.to_string()));
    }
    // Its links become sources like the rest: "Also on" and "Open on"
    if let Some(m) = more {
        versions.extend(m.links);
        about.extend(m.facts);
    }
    let first_artist = tracks.first().and_then(|t| t.artists.first().cloned());
    Ok(ItemPage {
        kind: "album".into(),
        id: format!("lib-{n}"),
        uri: canonical,
        target: serde_json::json!({ "album_id": n }),
        title: Some(a.title.clone()),
        artist: Some(PageLink {
            name: a
                .album_artist
                .clone()
                .or_else(|| first_artist.as_ref().map(|x| x.name.clone()))
                .unwrap_or_default(),
            id: first_artist.and_then(|x| x.id).map(|i| format!("lib-{i}")),
        })
        .filter(|l| !l.name.is_empty()),
        album: None,
        year: a.year,
        image: Some(cover(n)),
        source: "Your library".into(),
        source_id: "library".into(),
        plays_from: Some(PlaysFrom {
            service: "library".into(),
            kind: "album".into(),
            id: n.to_string(),
            label: "Your library".into(),
            url: None,
            mode: "full".into(),
        }),
        connect: Vec::new(),
        reading: false,
        pending: false,
        total_ms: songs.iter().filter_map(|t| t.duration_ms).sum(),
        songs,
        albums: Vec::new(),
        catalogue: None,
        open_on: open_on(&versions),
        versions,
        also_on: Vec::new(),
        joined: Vec::new(),
        opened_as: None,
        plays_note: None,
        unavailable: None,
        song_uri: None,
        link: None,
        on_pubky,
        about,
        blurb: about_text.as_ref().map(|t| t.text.clone()),
        about_text,
        image_credit: None,
        about_pending,
        section: "albums".into(),
        mb_match,
        related: Vec::new(),
        concerts: Vec::new(),
        suggested_tags: Vec::new(),
        ..Default::default()
    })
}

async fn library_artist(s: &Arc<NodeState>, n: i64, lang: &str) -> Result<ItemPage, ApiError> {
    let unknown = n == pm_library::UNKNOWN_ARTIST_ID;
    let (a, albums, tracks) = {
        let lib = s.library.lock().expect("library poisoned");
        if unknown {
            let a = lib
                .unknown_artist()?
                .ok_or_else(|| ApiError::not_found("every song has an artist"))?;
            let tracks: Vec<pm_library::Song> = lib
                .tracks_without_artist()?
                .into_iter()
                .map(|track| pm_library::Song {
                    track,
                    versions: Vec::new(),
                })
                .collect();
            let mut albums: Vec<pm_model::Album> = Vec::new();
            for al in tracks.iter().filter_map(|s| s.track.album.clone()) {
                if !albums.iter().any(|x| x.id == al.id) {
                    albums.push(al);
                }
            }
            (a, albums, tracks)
        } else {
            let a = lib
                .get_artist(n)?
                .ok_or_else(|| ApiError::not_found(format!("no artist {n}")))?;
            (a, lib.artist_albums(n)?, lib.artist_songs(n)?)
        }
    };
    let mb_match = if unknown {
        None
    } else {
        s.library.lock().expect("library poisoned").artist_match(n)?
    };
    if mb_match.is_none() && !unknown {
        crate::library_match::want_artist(&a.name);
    }
    // What is cached; a fetch runs in the background and the page asks again (about_pending)
    let (info, about_pending) = if unknown {
        (None, false)
    } else {
        crate::artist_info::artist_info_now(s, n, lang).unwrap_or((None, false))
    };
    let canonical = mb_match.map(|m| format!("https://musicbrainz.org/artist/{}", m.mbid));
    let on_pubky = match &canonical {
        Some(u) => crate::discover::on_pubky_for(s, u).await,
        None => None,
    };
    let mut about = Vec::new();
    if let Some(m) = mb_match {
        about.push(mb_fact("MusicBrainz", "artist", &m.mbid.to_string()));
    }
    about.push(fact(
        "In your library",
        format!(
            "{} · {}",
            crate::plural(a.albums, "album"),
            crate::plural(a.tracks, "song")
        ),
    ));
    if let Some(i) = &info {
        about.extend(i.facts.iter().cloned());
        for (label, u) in [
            ("Wikipedia", &i.wikipedia),
            ("Wikidata", &i.wikidata),
            ("Homepage", &i.homepage),
        ] {
            if let Some(u) = u {
                about.push(Fact {
                    label: label.into(),
                    value: u.clone(),
                    kind: FactKind::Ref,
                    href: Some(u.clone()),
                });
            }
        }
    }
    // An artist's top ten; every song for "Unknown artist", which is just a list
    let songs: Vec<ItemTrack> = tracks
        .iter()
        .take(if unknown { 1000 } else { 10 })
        .map(song_row)
        .collect();
    Ok(ItemPage {
        kind: "artist".into(),
        id: format!("lib-{n}"),
        uri: canonical,
        target: serde_json::json!({ "artist_id": n }),
        title: Some(a.name.clone()),
        artist: None,
        album: None,
        year: None,
        image: {
            let matched = s
                .library
                .lock()
                .expect("library poisoned")
                .get_setting(&format!("artist.picture.{n}"))
                .ok()
                .flatten()
                .is_some();
            let own = info.as_ref().is_some_and(|i| i.image);
            (own || matched).then(|| format!("/v1/library/artists/{n}/image"))
        },
        source: "Your library".into(),
        source_id: "library".into(),
        plays_from: Some(PlaysFrom {
            service: "library".into(),
            kind: "artist".into(),
            id: n.to_string(),
            label: "Your library".into(),
            url: None,
            mode: "full".into(),
        }),
        connect: Vec::new(),
        reading: false,
        pending: false,
        total_ms: songs.iter().filter_map(|t| t.duration_ms).sum(),
        songs,
        // Newest first; the library keeps no release type, so these are untyped ("Releases")
        albums: {
            let mut v: Vec<ItemAlbum> = albums
                .iter()
                .filter_map(|al| {
                    Some(ItemAlbum {
                        id: format!("lib-{}", al.id?),
                        title: al.title.clone(),
                        year: al.year,
                        image: al.id.map(cover),
                        page: String::new(),
                        upc: None,
                        release: Default::default(),
                    })
                })
                .collect();
            crate::releases::sort_albums(&mut v);
            v
        },
        catalogue: None,
        // MusicBrainz's and Pinakes' links become sources: "Also on" and "Open on"
        versions: info.iter().flat_map(|i| i.links.iter().cloned()).collect(),
        also_on: Vec::new(),
        joined: Vec::new(),
        opened_as: None,
        plays_note: None,
        unavailable: None,
        song_uri: None,
        link: None,
        open_on: Vec::new(),
        on_pubky,
        about,
        about_text: info.as_ref().and_then(|i| i.text.clone()),
        image_credit: info.as_ref().and_then(|i| i.image_credit.clone()),
        about_pending,
        blurb: info.and_then(|i| i.bio),
        section: "artists".into(),
        mb_match,
        related: Vec::new(),
        concerts: Vec::new(),
        suggested_tags: Vec::new(),
        ..Default::default()
    })
}

async fn external(s: &Arc<NodeState>, kind: &str, id: &str, url: &str, refresh: bool) -> ItemPage {
    let ext = crate::discover::load_external_with(s, url, refresh).await;
    let it = &ext.it;
    let mut versions = Vec::new();
    if let Some(t) = &it.in_library {
        if let Some(tid) = t.id {
            versions.push(Version {
                page: None,
                source: "library".into(),
                id: tid.0.to_string(),
                label: format!("Your library · {}", t.file.format),
                url: String::new(),
                uri: Some(format!("track:{}", tid.0)),
                ..Default::default()
            });
        }
    }
    if let (Some(a), None) = (ext.album_id, &it.in_library) {
        versions.push(Version {
            page: None,
            source: "library".into(),
            id: a.to_string(),
            label: "Your library".into(),
            url: String::new(),
            uri: None,
            ..Default::default()
        });
    }
    if let Some(p) = &it.page {
        if p.starts_with("http") && !it.also_on.iter().any(|v| v.url == *p) {
            versions.push(Version {
                page: None,
                source: it
                    .site
                    .clone()
                    .unwrap_or_else(|| "link".into())
                    .to_lowercase()
                    .replace(' ', "-"),
                id: String::new(),
                label: it.site.clone().unwrap_or_else(|| "This link".into()),
                url: p.clone(),
                uri: it.playable.clone(),
                ..Default::default()
            });
        }
    }
    versions.extend(it.also_on.iter().cloned());
    let on_pubky = match &ext.card {
        Some(r) => crate::discover::on_pubky_for(s, &r.card.uri).await,
        None => None,
    };
    let mut about = Vec::new();
    let card_fits = ext.card.as_ref().is_some_and(|r| {
        if kind != "song" {
            return true;
        }
        let lib = s.library.lock().expect("library poisoned");
        crate::discover::detail_links_fit(&lib, r)
    });
    // The item itself on every source (what tags "on the song" attach to)
    let song_uri = ext.card.as_ref().filter(|_| card_fits).and_then(|r| {
        let entity = match kind {
            "artist" => "artist",
            "album" => "release-group",
            _ => "recording",
        };
        r.mbid()
            .filter(|_| kind != "album")
            .map(|m| format!("https://musicbrainz.org/{entity}/{m}"))
            .or_else(|| {
                (kind == "song")
                    .then(|| {
                        r.isrcs()
                            .first()
                            .map(|i| format!("https://musicbrainz.org/isrc/{i}"))
                    })
                    .flatten()
            })
    });
    if let Some(r) = &ext.card {
        let f = r.facts();
        let entity = match kind {
            "artist" => "artist",
            "album" => "release",
            _ => "recording",
        };
        if card_fits {
            if let Some(m) = r.mbid() {
                about.push(mb_fact("MusicBrainz", entity, &m));
            }
            let isrcs = r.isrcs();
            if !isrcs.is_empty() {
                about.push(reference(
                    "ISRC",
                    isrcs.iter().take(3).cloned().collect::<Vec<_>>().join(", "),
                ));
            }
        }
        if let Some(u) = r.upc() {
            about.push(reference("UPC", u));
        }
        if let Some(d) = f.duration_secs() {
            about.push(fact("Length", format!("{}:{:02}", d / 60, d % 60)));
        }
        if let Some(a) = &f.album {
            about.push(fact("Album", a.clone()));
        }
        if let Some(t) = &f.artist_type {
            about.push(fact("Type", t.clone()));
        }
        if let Some(g) = &r.card.group {
            about.push(reference("Pinakes", format!("{} links in its group", g.size)));
        }
    }
    if let Some(site) = &it.site {
        about.push(Fact {
            label: "Link".into(),
            value: site.clone(),
            kind: FactKind::Ref,
            href: it.page.clone(),
        });
    }
    let c = ext.contents;
    let (pod_plays_from, pod_feed_url, pod_feed_id, pod_subscribed) = match it
        .feed_url
        .as_deref()
        .filter(|_| s.source_enabled(crate::podcasts::SOURCE_ID))
    {
        Some(feed_url) => {
            let sid = crate::podcasts::show_id(feed_url);
            let who = crate::accounts::asking().own();
            let sub_list = crate::podcasts::feeds_of(s, &who);
            let sub = sub_list.iter().find(|f| f.url == feed_url || f.id == sid);
            (
                Some(PlaysFrom {
                    service: crate::podcasts::SOURCE_ID.into(),
                    kind: "podcast".into(),
                    id: sid,
                    label: "Podcasts".into(),
                    url: Some(feed_url.to_string()),
                    mode: "full".into(),
                }),
                Some(feed_url.to_string()),
                sub.map(|f| f.id.clone()),
                Some(sub.is_some()),
            )
        }
        None => (None, None, None, None),
    };
    let song_self = (kind == "song").then(|| ItemTrack {
        title: it.title.clone().unwrap_or_default(),
        artist: it.artist.clone(),
        page: it.page.clone(),
        uri: it.playable.clone(),
        image: it.image.clone(),
        id: Some(id.to_string()),
        album: it.album.clone(),
        album_id: it.album_id.clone(),
        ..Default::default()
    });
    ItemPage {
        kind: kind.into(),
        id: id.into(),
        uri: Some(it.uri.clone()),
        target: serde_json::json!({ "uri": it.uri }),
        title: it.title.clone(),
        artist: it.artist.clone().map(|name| PageLink { name, id: None }),
        album: (kind == "song")
            .then(|| it.album.clone())
            .flatten()
            .map(|name| PageLink {
                name,
                id: it.album_id.clone(),
            }),
        year: None,
        image: it.image.clone(),
        source: it.site.clone().unwrap_or_else(|| "Pubky".into()),
        source_id: id
            .split_once('-')
            .map(|(p, _)| p)
            .filter(|p| matches!(*p, "tidal" | "deezer" | "spotify"))
            .map(str::to_string)
            .unwrap_or_else(|| {
                it.site
                    .clone()
                    .unwrap_or_default()
                    .to_lowercase()
                    .replace(' ', "-")
            }),
        // Nothing here plays (the archive restricts the item): no "plays from" either
        plays_from: if c.unavailable.is_some() {
            None
        } else {
            pod_plays_from
                .or_else(|| c.plays_from.clone())
                .or_else(|| it.plays_from.clone())
        },
        connect: if c.connect.is_empty() {
            it.connect.clone()
        } else {
            c.connect.clone()
        },
        reading: ext.reading,
        pending: ext.pending,
        total_ms: c.total_ms,
        songs: if c.tracks.is_empty() {
            song_self.into_iter().collect()
        } else {
            c.tracks
        },
        albums: c.albums,
        catalogue: c.catalogue,
        open_on: open_on(&versions),
        versions,
        also_on: Vec::new(),
        joined: Vec::new(),
        opened_as: None,
        plays_note: None,
        unavailable: c.unavailable.clone(),
        song_uri: song_uri.or_else(|| it.uri.contains("://musicbrainz.org/").then(|| it.uri.clone())),
        link: Some(
            it.page
                .clone()
                .filter(|p| p.starts_with("http"))
                .unwrap_or_else(|| url.to_string()),
        )
        .filter(|l| !l.contains("://musicbrainz.org/")),
        on_pubky,
        about,
        blurb: it.description.clone().filter(|d| !d.is_empty() && kind != "song"),
        section: if it.in_library.is_some() { "albums" } else { "home" }.into(),
        mb_match: None,
        about_text: None,
        image_credit: None,
        about_pending: false,
        related: Vec::new(),
        concerts: Vec::new(),
        suggested_tags: Vec::new(),
        feed_url: pod_feed_url,
        feed_id: pod_feed_id,
        subscribed: pod_subscribed,
    }
}

#[cfg(test)]
mod instance_tests {
    use super::*;

    fn v(source: &str, label: &str, url: &str, uri: Option<&str>) -> Version {
        Version {
            page: None,
            source: source.into(),
            id: String::new(),
            label: label.into(),
            url: url.into(),
            uri: uri.map(str::to_string),
            ..Default::default()
        }
    }

    /// The owner's "Trip to Serbia" page listed TIDAL twice and MusicBrainz as a version.
    #[test]
    fn one_entry_per_source_and_never_the_page_itself() {
        let mut pg = ItemPage {
            kind: "song".into(),
            id: "lib-7".into(),
            source: "Your library".into(),
            source_id: "library".into(),
            section: "tracks".into(),
            mb_match: None,
            about_text: None,
            image_credit: None,
            about_pending: false,
            suggested_tags: Vec::new(),
            target: serde_json::json!({}),
            versions: vec![
                v("library", "Your library · FLAC", "", Some("track:7")),
                v(
                    "tidal",
                    "TIDAL · FLAC 16/44.1",
                    "https://tidal.com/browse/track/111",
                    Some("tidal:track:111"),
                ),
                v(
                    "tidal",
                    "TIDAL · FLAC 16/44.1",
                    "https://tidal.com/browse/track/222",
                    Some("tidal:track:222"),
                ),
                v(
                    "deezer",
                    "Deezer · Trip to Serbia",
                    "https://www.deezer.com/track/9",
                    Some("deezer:track:9"),
                ),
                v(
                    "musicbrainz",
                    "MusicBrainz · tagged on Pubky",
                    "https://musicbrainz.org/recording/x",
                    None,
                ),
            ],
            ..Default::default()
        };
        split_sources(&mut pg, &["deezer".into(), "library".into(), "tidal".into()]);
        let got: Vec<(&str, Option<&str>)> = pg
            .also_on
            .iter()
            .map(|v| (v.source.as_str(), v.page.as_deref()))
            .collect();
        assert_eq!(
            got,
            vec![("deezer", Some("deezer-9")), ("tidal", Some("tidal-111"))]
        );
        assert_eq!(pg.open_on.len(), 2);
    }
}

#[cfg(test)]
mod in_collections_tests {
    use super::*;
    use pm_pubky::pinakes::{CollectionRef, CollectionsPage};

    /// The owner's own is marked, a line that isn't a post is left out of the rows and the count,
    /// and the count is the card's count less what was left out.
    #[test]
    fn the_rows_mark_the_owners_and_count_what_the_node_can_open() {
        const A: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const B: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        let page = CollectionsPage {
            items: vec![
                CollectionRef {
                    uri: format!("pubky://{A}/pub/social/v1/posts/0035WKVKQDHSM"),
                    author: A.into(),
                },
                CollectionRef {
                    uri: "https://example.org/not-a-post".into(),
                    author: String::new(),
                },
                CollectionRef {
                    uri: format!("pubky://{B}/pub/social/v1/posts/00351MT54YS9G"),
                    author: B.into(),
                },
            ],
            total: None,
            cursor: Some("next".into()),
        };
        // A key in the SDK's `pubky<z32>` form (accepted on input) compares as the bare key
        let session_key = format!("pubky{A}");
        assert_eq!(crate::sync::raw_key(&session_key), A);
        let ic = in_collections(&page, Some(5), Some(crate::sync::raw_key(&session_key)));
        assert_eq!(ic.count, 4, "five in all, one line the node can't open");
        assert_eq!(ic.items.len(), 2);
        assert!(ic.items[0].mine && ic.items[0].author == A && ic.items[0].id == "0035WKVKQDHSM");
        assert!(!ic.items[1].mine && ic.items[1].name.is_none());
        let none = in_collections(&page, Some(5), None);
        assert!(none.items.iter().all(|c| !c.mine));
        // No count on the card (an older daemon): a page total if one came, else what is listed
        assert_eq!(
            in_collections(&page, None, None).count,
            2,
            "never an invented total"
        );
        let old = CollectionsPage {
            total: Some(5),
            ..page.clone()
        };
        assert_eq!(in_collections(&old, None, None).count, 4);
        // A card count behind the page never shows fewer than are listed
        assert_eq!(in_collections(&page, Some(1), None).count, 2);
        // The whole list (no next cursor) is counted as listed, whatever the card said
        let whole = CollectionsPage {
            cursor: None,
            ..page.clone()
        };
        assert_eq!(in_collections(&whole, Some(5), None).count, 2);
        let empty = in_collections(&CollectionsPage::default(), Some(0), Some(A));
        assert_eq!((empty.count, empty.items.len()), (0, 0));
    }

    #[test]
    fn youtube_video_id_parses_query_and_short_links() {
        use crate::discover::youtube_video_id;
        assert_eq!(
            youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            youtube_video_id("https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            youtube_video_id("https://youtu.be/dQw4w9WgXcQ?t=42").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(youtube_video_id("https://youtu.be/dQw4w9WgXcQ/extra"), None);
    }
}
