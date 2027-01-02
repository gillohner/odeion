//! Discovery (M10 groundwork): Pinakes trends, tags and friends' activity,
//! each item joined to the library by its canonical URL so the controller
//! can play what the user owns and link out for the rest.

use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use futures_util::StreamExt;
use pm_library::Library;
use pm_model::MusicUri;
use pm_pubky::{DiscoveredItem, Discovery};
// Item page ids are shared with the phone (pm-sources)
pub(crate) use pm_sources::pages::{page_id, page_of_queue_uri, url_of_page};
use std::sync::Arc;

fn discovery(s: &NodeState) -> Result<Arc<Discovery>, ApiError> {
    s.discovery().ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "discovery is off: set the upstream contact (an email or URL) in Settings or as `contact` in the node config",
        )
    })
}

/// `MusicRecording` → `track`, `MusicAlbum` → `album`, `MusicGroup`/`Person`
/// → `artist`, podcasts → `podcast`, `MusicEvent` → `concert`.
fn kind_of(card: &pm_pubky::pinakes::Card) -> String {
    match card.type_.as_deref() {
        Some("MusicRecording" | "MusicComposition") => "track",
        Some("MusicAlbum" | "MusicRelease") => "album",
        Some("MusicGroup" | "Person") => "artist",
        Some("MusicPlaylist") => "playlist",
        Some("PodcastSeries" | "PodcastEpisode") => "podcast",
        Some("MusicEvent") => "concert",
        _ => "other",
    }
    .into()
}

pub(crate) fn kind_of_card(card: &pm_pubky::pinakes::Card) -> String {
    kind_of(card)
}

/// What Qobuz calls every public page of its own.
pub(crate) fn site_title(title: &str) -> bool {
    matches!(title.trim(), "Open Qobuz" | "Qobuz Player Widget")
}

/// Whether a Qobuz link's title is only what Qobuz calls every public page ("Open Qobuz"): a card
/// read from the page has that and nothing of the song.
pub(crate) fn only_the_site(uri: &str, title: Option<&str>) -> bool {
    title.is_some_and(site_title) && service_link(uri, false).is_some_and(|l| l.service == "qobuz")
}

/// A card's title, `None` when it names only the service ([`only_the_site`]).
fn card_title(c: &pm_pubky::pinakes::Card) -> Option<String> {
    c.name.clone().filter(|t| !only_the_site(&c.uri, Some(t)))
}

/// Name a service's item that has no title from the service itself; what is known stays.
async fn name_from_service(s: &NodeState, it: &mut DiscoverItem) -> bool {
    it.title.is_none() && fill_from_service(s, it).await
}

/// Takes what an item lacks (name, artist, cover, album) from the service itself.
async fn fill_from_service(s: &NodeState, it: &mut DiscoverItem) -> bool {
    let url = it.page.clone().unwrap_or_else(|| it.uri.clone());
    if service_link(&url, true).is_none() {
        return false;
    }
    let Some(named) = describe_from_provider(s, &url)
        .await
        .filter(|n| n.title.is_some())
    else {
        return false;
    };
    it.title = it.title.take().or(named.title);
    it.artist = it.artist.take().or(named.artist);
    it.image = it.image.take().or(named.image);
    it.album = it.album.take().or(named.album);
    it.album_id = it.album_id.take().or(named.album_id);
    true
}

/// What is written down here about a link fills what its item lacks; asks nobody.
fn name_from_here(s: &NodeState, it: &mut DiscoverItem) {
    let url = it.page.clone().unwrap_or_else(|| it.uri.clone());
    let kept = {
        let lib = s.library.lock().expect("library poisoned");
        crate::song_identity::cached_link_meta(&lib, &url)
    };
    fill_name(it, kept);
}

/// The names a song was played or queued with here, for when nobody else can say them: the asking
/// listener's own plays, and the queues of the zones they may see.
fn name_from_plays(s: &NodeState, it: &mut DiscoverItem) {
    if it.title.is_some() || it.kind != "track" {
        return;
    }
    let url = it.page.clone().unwrap_or_else(|| it.uri.clone());
    let played = crate::personal_listens::name_of(s, &url);
    fill_name(it, played.or_else(|| queued_name(s, &url)));
}

fn queued_name(s: &NodeState, url: &str) -> Option<crate::song_identity::CachedLinkMeta> {
    let link = crate::song_identity::link_key(url);
    let zones = s.zones.list();
    let queued = zones
        .iter()
        .filter(|z| crate::accounts::asking_may_use_zone(s, &z.id.0))
        .filter_map(|z| s.zones.get(&z.id))
        .flat_map(|z| z.queue())
        .find(|q| q.title.is_some() && crate::song_identity::link_key(&q.uri) == link)?;
    Some(crate::song_identity::CachedLinkMeta {
        title: queued.title,
        artist: queued.artist,
        album: queued.album,
        album_id: queued.album_id,
        image: queued.image,
        duration_ms: queued.duration_ms,
    })
}

fn fill_name(it: &mut DiscoverItem, known: Option<crate::song_identity::CachedLinkMeta>) {
    let Some(m) = known else { return };
    it.title = it.title.take().or(m.title);
    it.artist = it.artist.take().or(m.artist);
    it.album = it.album.take().or(m.album);
    it.album_id = it.album_id.take().or(m.album_id);
    it.image = it.image.take().or(m.image);
}

/// A row for any card: music links through the library and the resolver,
/// podcasts and concerts as they are (they open their own page).
pub(crate) fn post_author_of(cache_uri: Option<&str>, it: &DiscoverItem) -> Option<String> {
    crate::shared::parse_social_post(&it.uri)
        .or_else(|| cache_uri.and_then(crate::shared::parse_social_post))
        .map(|(author, _)| author)
}

/// Resolve Nexus creator names for shared `MusicPlaylist` cards missing `artist`.
/// Returns `true` if Nexus failed or timed out so callers know results may be incomplete.
pub(crate) async fn resolve_playlist_authors<'a>(
    s: &NodeState,
    mut items: Vec<(Option<&'a str>, &'a mut DiscoverItem)>,
    budget: Option<std::time::Duration>,
) -> bool {
    let mut author_ids: Vec<String> = items
        .iter()
        .filter(|(_, it)| it.artist.is_none() && it.kind == "playlist")
        .filter_map(|(u, it)| post_author_of(*u, it))
        .collect();
    author_ids.sort();
    author_ids.dedup();
    if author_ids.is_empty() {
        return false;
    }
    // Only names are read, and listeners ask too: Nexus is not told who looks.
    let fut = crate::profiles::cards_for_viewer_checked(s, &author_ids, None);
    let lookup = match budget {
        Some(b) if b.is_zero() => None,
        Some(b) => tokio::time::timeout(b, fut).await.ok(),
        None => Some(fut.await),
    };
    let Some(lookup) = lookup else {
        return true;
    };
    let failed = lookup.error.is_some();
    for (u, it) in &mut items {
        if it.artist.is_some() || it.kind != "playlist" {
            continue;
        }
        if let Some(author) = post_author_of(*u, it) {
            if let Some(card) = lookup.cards.get(&author) {
                if card.known || lookup.error.is_none() {
                    it.artist = Some(card.name.clone());
                }
            }
        }
    }
    failed
}

pub(crate) fn card_item(acc: &ServiceAccess, lib: &Library, c: &pm_pubky::pinakes::Card) -> DiscoverItem {
    let order = crate::play_from::global_order(lib);
    card_item_with_order(acc, &order, lib, c)
}

pub(crate) fn card_item_with_order(
    acc: &ServiceAccess,
    order: &[String],
    lib: &Library,
    c: &pm_pubky::pinakes::Card,
) -> DiscoverItem {
    if let Ok(uri) = MusicUri::parse(&c.uri) {
        let d = DiscoveredItem {
            uri,
            card: c.clone(),
            taggers: None,
        };
        return item_with_order(acc, order, lib, &d);
    }
    DiscoverItem {
        versions: 0,
        uri: c.uri.clone(),
        title: card_title(c),
        artist: c.artist_hint(),
        album: c.album.clone(),
        description: c.description.clone().or_else(|| c.start.clone()),
        image: c.image.clone(),
        taggers: None,
        in_library: None,
        kind: kind_of(c),
        site: c.site.clone().or_else(|| site_of(&c.uri)),
        pinakes_id: Some(c.id.clone()),
        group_size: c.group.as_ref().map(|g| g.size),
        group_id: c.group.as_ref().map(|g| g.id.clone()),
        playable: None,
        also_on: also_on_rows(&c.also_on),
        page: Some(c.uri.clone()),
        plays_from: None,
        connect: Vec::new(),
        ..Default::default()
    }
}

fn site_slug(site: &str) -> String {
    site.to_lowercase().replace(' ', "-")
}

/// `also_on` entries as Versions rows (tagged first, playable when the node streams the service).
pub(crate) fn also_on_rows(links: &[pm_pubky::pinakes::AlsoOn]) -> Vec<Version> {
    let mut v: Vec<&pm_pubky::pinakes::AlsoOn> = links.iter().collect();
    v.sort_by_key(|a| !a.is_tagged());
    v.into_iter()
        .map(|a| {
            let site = a.site.clone().unwrap_or_else(|| "link".into());
            Version {
                page: None,
                source: crate::song_sources::service_of(&a.uri)
                    .map(str::to_string)
                    .unwrap_or_else(|| site_slug(&site)),
                id: a.id.clone().unwrap_or_default(),
                label: site.clone(),
                url: a.uri.clone(),
                uri: playable_uri(&a.uri),
                ..Default::default()
            }
        })
        .collect()
}

fn find_track_in_library(lib: &Library, d: &DiscoveredItem) -> Option<pm_model::Track> {
    let multi_card = pm_pubky::song_identity::card_is_multi_recording(&d.card);
    if !multi_card {
        if let Some(t) = lib
            .tracks_by_canonical(&d.uri)
            .ok()
            .and_then(|v| v.into_iter().next())
        {
            return Some(t);
        }
    }
    if !multi_card {
        if let Some(mbid) = d.card.mbid.as_deref().and_then(|m| pm_model::Mbid::parse(m).ok()) {
            if let Some(t) = lib.tracks_by_mbid(mbid).ok().and_then(|v| v.into_iter().next()) {
                return Some(t);
            }
        }
    }
    if !multi_card {
        if let Some(isrc) = d
            .card
            .isrc
            .as_deref()
            .filter(|i| !crate::song_identity::is_multi_recording_isrc(lib, i))
        {
            if let Some(t) = lib.tracks_by_isrc(isrc).ok().and_then(|v| v.into_iter().next()) {
                return Some(t);
            }
        }
    }
    if multi_card {
        return None;
    }
    for alt in &d.card.also_on {
        if let Ok(u) = MusicUri::parse(&alt.uri) {
            match &u {
                MusicUri::Isrc { isrc }
                    if crate::song_identity::is_multi_recording_isrc(lib, isrc.as_str()) =>
                {
                    continue;
                }
                _ => {}
            }
            if let Some(t) = lib
                .tracks_by_canonical(&u)
                .ok()
                .and_then(|v| v.into_iter().next())
            {
                return Some(t);
            }
            match u {
                MusicUri::Recording { mbid } => {
                    if let Some(t) = lib.tracks_by_mbid(mbid).ok().and_then(|v| v.into_iter().next()) {
                        return Some(t);
                    }
                }
                MusicUri::Isrc { isrc } => {
                    if let Some(t) = lib
                        .tracks_by_isrc(isrc.as_str())
                        .ok()
                        .and_then(|v| v.into_iter().next())
                    {
                        return Some(t);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

fn item(acc: &ServiceAccess, lib: &Library, d: &DiscoveredItem) -> DiscoverItem {
    let order = crate::play_from::global_order(lib);
    item_with_order(acc, &order, lib, d)
}

fn item_with_order(acc: &ServiceAccess, order: &[String], lib: &Library, d: &DiscoveredItem) -> DiscoverItem {
    let in_library = find_track_in_library(lib, d).or_else(|| {
        crate::song_identity::matching_library_tracks(lib, &d.card.uri, Some(&d.card))
            .into_iter()
            .next()
    });
    let mut it = DiscoverItem {
        versions: 0,
        uri: d.uri.to_url(),
        title: card_title(&d.card),
        artist: d.card.artist_hint(),
        album: d.card.album.clone(),
        description: d.card.description.clone(),
        image: d.card.image.clone(),
        taggers: d.taggers,
        in_library,
        kind: kind_of(&d.card),
        site: d.card.site.clone(),
        pinakes_id: Some(d.card.id.clone()),
        group_size: d.card.group.as_ref().map(|g| g.size),
        group_id: d.card.group.as_ref().map(|g| g.id.clone()),
        playable: playable_uri(&d.card.uri),
        also_on: also_on_rows(&d.card.also_on),
        page: Some(d.card.uri.clone()),
        plays_from: None,
        connect: Vec::new(),
        entry_uris: vec![d.card.uri.clone()],
        ..Default::default()
    };
    let r = resolve_with_order(acc, order, &it, None);
    it.plays_from = r.plays_from;
    it.connect = r.connect;
    it.sources = build_sources_from_item(acc, order, &it);
    it
}

pub(crate) fn build_sources_from_item(
    acc: &ServiceAccess,
    order: &[String],
    it: &DiscoverItem,
) -> Vec<pm_model::SourceMeta> {
    let mut out: Vec<pm_model::SourceMeta> = Vec::new();
    if let Some(t) = &it.in_library {
        out.push(pm_model::SourceMeta {
            service: "library".into(),
            name: "Your library".into(),
            url: None,
            label: format!("Your library · {}", t.file.format),
            mode: "full".into(),
            available: true,
            stream_uri: t.id.map(|i| format!("track:{}", i.0)),
            track_id: t.id.map(|i| i.0),
            title: Some(t.title.clone()),
            artist: (!t.artists.is_empty()).then(|| {
                t.artists
                    .iter()
                    .map(|a| a.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            }),
            album: t.album.as_ref().map(|a| a.title.clone()),
            album_id: t.album.as_ref().and_then(|a| a.id).map(|id| id.to_string()),
            image: t
                .album
                .as_ref()
                .and_then(|a| a.id)
                .map(|id| format!("/v1/art/album/{id}")),
            duration_ms: t.duration_ms,
            year: t.album.as_ref().and_then(|a| a.year),
        });
    }
    for s in &it.sources {
        if !out.iter().any(|x| x.service == s.service && x.url == s.url) {
            out.push(s.clone());
        }
    }
    let mut push_svc = |svc: &str, url: Option<String>, tagged: bool| {
        let access_mode = access(acc, svc);
        let available = matches!(access_mode, Access::Full | Access::External);
        let mode = match access_mode {
            Access::Full => "full",
            Access::External => "connect",
            Access::Preview => "preview",
            Access::No => "none",
        }
        .to_string();
        let meta = pm_model::SourceMeta {
            service: svc.to_string(),
            name: service_title(svc).to_string(),
            url,
            label: if access_mode == Access::No {
                format!("{} · not connected", service_title(svc))
            } else {
                service_title(svc).to_string()
            },
            mode,
            available,
            stream_uri: if tagged { it.playable.clone() } else { None },
            track_id: None,
            title: it.title.clone(),
            artist: it.artist.clone(),
            album: it.album.clone(),
            album_id: it.album_id.clone(),
            image: it.image.clone(),
            duration_ms: None,
            year: None,
        };
        if !out.iter().any(|x| x.service == meta.service && x.url == meta.url) {
            out.push(meta);
        }
    };
    if let Some(l) = it
        .page
        .as_deref()
        .and_then(|p| service_link(p, it.taggers.unwrap_or(0) > 0))
    {
        push_svc(l.service, Some(l.url), true);
    }
    for u in &it.entry_uris {
        if let Some(l) = service_link(u, it.taggers.unwrap_or(0) > 0) {
            push_svc(l.service, Some(l.url), false);
        }
    }
    for v in &it.also_on {
        if let Some(l) = service_link(&v.url, v.label.contains("tagged")) {
            if matches!(l.service, "archive" | "audius") && l.kind != it.kind {
                continue;
            }
            push_svc(l.service, Some(l.url), false);
        }
    }
    let pos = |svc: &str| order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
    out.sort_by_key(|s| (!s.available, pos(&s.service)));
    out
}

// ---- playback resolution (steward UX brief §3) ----

/// A service page the node understands: `tidal.com/track/1`, `tidal.com/album/2`,
/// `deezer.com/album/3`, `open.spotify.com/track/4`, ….
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ServiceLink {
    pub service: &'static str,
    pub kind: &'static str,
    pub id: String,
    pub url: String,
    pub tagged: bool,
    /// The page the item itself is (played first among equals).
    pub own: bool,
}

pub(crate) fn service_link(url: &str, tagged: bool) -> Option<ServiceLink> {
    let (service, kind, id) = pm_sources::pages::service_link(url)?;
    Some(ServiceLink {
        service,
        kind,
        id,
        url: url.to_string(),
        tagged,
        own: false,
    })
}

/// How this node can use a service right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    /// Streams full tracks into the zone.
    Full,
    /// Plays on the service's own device (Spotify Connect).
    External,
    /// 30 s excerpts only.
    Preview,
    /// Not connected: an account or credentials are needed.
    No,
}

/// What each service can do for this node right now. Computed once, before
/// any library lock: the session loaders take that lock themselves.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ServiceAccess {
    /// No account: the archive's open items and Audius's songs stream for everyone
    archive: Access,
    audius: Access,
    jamendo: Access,
    tidal: Access,
    qobuz: Access,
    spotify: Access,
    deezer: Access,
    /// The services switched off on Sources (bits in `OFF_IDS` order).
    off: u8,
}

const OFF_IDS: [&str; 7] = [
    "tidal", "qobuz", "spotify", "jamendo", "deezer", "archive", "audius",
];

/// Whether `service` is switched off on Sources.
pub(crate) fn turned_off(acc: &ServiceAccess, service: &str) -> bool {
    OFF_IDS
        .iter()
        .position(|x| *x == service)
        .is_some_and(|i| acc.off & (1 << i) != 0)
}

pub(crate) fn service_access(s: &NodeState) -> ServiceAccess {
    let on = |id: &str, a: Access| if s.source_enabled(id) { a } else { Access::No };
    ServiceAccess {
        off: OFF_IDS
            .iter()
            .enumerate()
            .filter(|(_, id)| !s.source_enabled(id))
            .fold(0, |m, (i, _)| m | (1 << i)),
        deezer: on("deezer", Access::Preview),
        archive: on("archive", Access::Full),
        audius: on("audius", Access::Full),
        // No account: the node's developer app is enough
        jamendo: on(
            "jamendo",
            if crate::jamendo::configured(s) {
                Access::Full
            } else {
                Access::No
            },
        ),
        tidal: on(
            "tidal",
            // Full tracks come from the official sign-in or from the unofficial mode's own one
            if crate::tidal::connected(s) || crate::tidal_unofficial::streams(s, &crate::accounts::asking()) {
                Access::Full
            } else {
                Access::No
            },
        ),
        qobuz: on(
            "qobuz",
            if crate::qobuz::ready(s, &crate::accounts::asking()).is_ok() {
                Access::Full
            } else {
                Access::No
            },
        ),
        spotify: on(
            "spotify",
            if crate::spotify::load_user(s, &crate::accounts::asking()).is_some() {
                Access::External
            } else {
                Access::No
            },
        ),
    }
}

#[cfg(test)]
pub(crate) fn test_full_archive_access() -> ServiceAccess {
    ServiceAccess {
        archive: Access::Full,
        audius: Access::Full,
        jamendo: Access::No,
        tidal: Access::No,
        qobuz: Access::No,
        spotify: Access::No,
        deezer: Access::Preview,
        off: 0,
    }
}

pub(crate) fn access(acc: &ServiceAccess, service: &str) -> Access {
    match service {
        "tidal" => acc.tidal,
        "qobuz" => acc.qobuz,
        "jamendo" => acc.jamendo,
        "deezer" => acc.deezer,
        "spotify" => acc.spotify,
        "archive" => acc.archive,
        "audius" => acc.audius,
        _ => Access::No,
    }
}

/// A service's name as people say it ("TIDAL", "Deezer", …).
pub(crate) fn service_title(id: &str) -> String {
    match id {
        "tidal" => "TIDAL".into(),
        "qobuz" => "Qobuz".into(),
        "deezer" => "Deezer".into(),
        "spotify" => "Spotify".into(),
        "archive" => "Internet Archive".into(),
        "audius" => "Audius".into(),
        "jamendo" => "Jamendo".into(),
        "youtube" => "YouTube".into(),
        other => other.to_string(),
    }
}

pub(crate) fn service_name(id: &str) -> &'static str {
    match id {
        "tidal" => "TIDAL",
        "qobuz" => "Qobuz",
        "deezer" => "Deezer",
        "spotify" => "Spotify",
        "jamendo" => "Jamendo",
        "archive" => "Internet Archive",
        "audius" => "Audius",
        _ => "service",
    }
}

/// The id a service's `item()` takes for a link: the archive's bare identifier, an Audius
/// permalink (resolved by Audius), else `kind:id`.
fn svc_item_id(l: &ServiceLink) -> String {
    match l.service {
        "archive" if l.kind == "track" => format!("track:{}", l.id),
        "archive" => l.id.clone(),
        "audius" => format!("{}{}", crate::audius::PERMALINK, l.id),
        _ => format!("{}:{}", l.kind, l.id),
    }
}

pub(crate) fn plays_from_link(l: &ServiceLink, a: Access) -> PlaysFrom {
    let name = service_name(l.service);
    PlaysFrom {
        service: l.service.to_string(),
        kind: l.kind.to_string(),
        id: format!("{}:{}", l.kind, l.id),
        label: match a {
            Access::Preview => format!("{name} · 30 s preview"),
            Access::External => format!("{name} · plays on a Connect device"),
            _ => name.to_string(),
        },
        url: Some(l.url.clone()),
        mode: match a {
            Access::Preview => "preview",
            Access::External => "connect",
            _ => "full",
        }
        .into(),
    }
}

#[derive(Clone)]
pub(crate) struct Resolution {
    pub plays_from: Option<PlaysFrom>,
    pub link: Option<ServiceLink>,
    pub connect: Vec<String>,
    pub preview: Option<(PlaysFrom, ServiceLink)>,
}

/// Where an item plays from: the library when the recording (or album) is
/// owned, else the best service link the node can stream (tagged links
/// first, TIDAL before Spotify Connect), else nothing, with the services
/// that have it. Previews are offered separately, never as the answer.
/// No network: the links come with the card.
pub(crate) fn resolve(acc: &ServiceAccess, it: &DiscoverItem, album_id: Option<i64>) -> Resolution {
    let default_order: Vec<String> = [
        "library",
        "tidal",
        "qobuz",
        "deezer",
        "spotify",
        "bandcamp",
        "soundcloud",
        "audius",
        "archive",
        "jamendo",
        "youtube",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    resolve_with_order(acc, &default_order, it, album_id)
}

pub(crate) fn resolve_with_order(
    acc: &ServiceAccess,
    order: &[String],
    it: &DiscoverItem,
    album_id: Option<i64>,
) -> Resolution {
    let pos = |svc: &str| order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
    let lib_pf = if let Some(t) = &it.in_library {
        let fmt = t.file.format.to_string();
        Some(PlaysFrom {
            service: "library".into(),
            kind: "track".into(),
            id: t.id.map(|i| i.0.to_string()).unwrap_or_default(),
            label: format!("Your library · {fmt}"),
            url: None,
            mode: "full".into(),
        })
    } else {
        album_id.map(|a| PlaysFrom {
            service: "library".into(),
            kind: "album".into(),
            id: a.to_string(),
            label: "Your library".into(),
            url: None,
            mode: "full".into(),
        })
    };

    let mut links: Vec<ServiceLink> = Vec::new();
    let mut push = |mut l: ServiceLink, own: bool| {
        if own {
            l.own = true;
        }
        if matches!(l.service, "archive" | "audius") && !it.kind.is_empty() && l.kind != it.kind {
            return;
        }
        if !links
            .iter()
            .any(|x| x.service == l.service && x.kind == l.kind && x.id == l.id)
        {
            links.push(l);
        }
    };
    if let Some(l) = it
        .page
        .as_deref()
        .and_then(|p| service_link(p, it.taggers.unwrap_or(0) > 0))
    {
        push(l, true);
    }
    for u in &it.entry_uris {
        if let Some(l) = service_link(u, it.taggers.unwrap_or(0) > 0) {
            push(l, false);
        }
    }
    for s in &it.sources {
        if let Some(u) = s.url.as_deref() {
            if let Some(l) = service_link(u, it.taggers.unwrap_or(0) > 0) {
                push(l, false);
            }
        }
    }
    for v in &it.also_on {
        if let Some(l) = service_link(&v.url, v.label.contains("tagged")) {
            push(l, false);
        }
    }
    let rank = |l: &ServiceLink| {
        let tier = match access(acc, l.service) {
            Access::Full => 0usize,
            Access::External => 1usize,
            _ => 9usize,
        };
        (tier, pos(l.service), !l.own, !l.tagged)
    };
    let mut sorted = links.clone();
    sorted.sort_by_key(rank);
    let best_link = sorted
        .iter()
        .find(|l| matches!(access(acc, l.service), Access::Full | Access::External))
        .cloned();
    let link_wins_lib = match (&lib_pf, &best_link) {
        (Some(_), Some(l)) => {
            matches!(access(acc, l.service), Access::Full) && pos(l.service) < pos("library")
        }
        (None, Some(_)) => true,
        _ => false,
    };
    if !link_wins_lib {
        if let Some(pf) = lib_pf {
            return Resolution {
                plays_from: Some(pf),
                link: None,
                connect: Vec::new(),
                preview: None,
            };
        }
    }
    let preview = links
        .iter()
        .find(|l| access(acc, l.service) == Access::Preview && l.kind == "track")
        .map(|l| (plays_from_link(l, Access::Preview), l.clone()));
    let mut connect: Vec<String> = links
        .iter()
        .filter(|l| access(acc, l.service) == Access::No)
        .map(|l| l.service.to_string())
        .collect();
    let mut seen = std::collections::HashSet::new();
    connect.retain(|x| seen.insert(x.clone()));
    Resolution {
        plays_from: best_link
            .as_ref()
            .map(|l| plays_from_link(l, access(acc, l.service))),
        link: best_link,
        connect,
        preview,
    }
}

/// A MusicBrainz card without links (Pinakes is making MusicBrainz links
/// their own hubs; until their cards carry `also_on`): ask by `key=mbid:` and
/// resolve again.
pub(crate) async fn fill_from_key(s: &NodeState, it: &mut DiscoverItem, album_id: Option<i64>) {
    if !it.also_on.is_empty() || it.in_library.is_some() {
        return;
    }
    // A MusicBrainz recording asks by `mbid:`, an ISRC link by `isrc:`
    let page = it.page.clone().unwrap_or_else(|| it.uri.clone());
    let key = if let Some(m) = page.strip_prefix("https://musicbrainz.org/recording/") {
        format!("mbid:{}", m.trim_end_matches('/'))
    } else if let Some(i) = page.strip_prefix("https://musicbrainz.org/isrc/") {
        format!("isrc:{}", i.trim_end_matches('/').to_ascii_uppercase())
    } else {
        return;
    };
    it.also_on = also_on_versions(s, &key, &format!("pinakes.version.{key}")).await;
    let r = resolve(&service_access(s), it, album_id);
    it.plays_from = r.plays_from;
    it.connect = r.connect;
}

/// The video a YouTube link names, however it was shared (`youtu.be`, `&t=42s`).
pub(crate) fn youtube_video_id(raw: &str) -> Option<String> {
    pm_sources::pages::service_item(raw)
        .filter(|(svc, _, _)| *svc == "youtube")
        .map(|(_, _, id)| id)
}

/// `GET /v1/discover/play?uri=…`: what to queue for an item, resolved through
/// the node's connected services; albums expand to their tracks on the
/// chosen service.
pub(crate) async fn play_plan(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<PlayPlan> {
    let Some(uri) = q.uri.clone().filter(|u| !u.trim().is_empty()) else {
        return Err(ApiError::bad_request("uri is required"));
    };
    let uri = uri.trim().to_string();
    let r = match crate::pinakes_reader::card(&s, &uri).await {
        crate::pinakes_reader::Card::Found(r) => Some(*r),
        _ => None,
    };
    let mut used_local_id_fallback = false;
    // Pinakes knows it: every link of the group. Otherwise the provider's own page.
    let (it, album_id, album_name, duration) = match &r {
        Some(r) => {
            let (mut it, a) = detail_item(&s, r);
            fill_from_key(&s, &mut it, a).await;
            name_from_service(&s, &mut it).await;
            let f = r.facts();
            (it, a, f.album.clone(), f.duration_secs())
        }
        None => match describe_from_provider(&s, &uri).await {
            Some(it) => {
                let alb = it.album.clone();
                (it, None, alb, None)
            }
            // A MusicBrainz recording or ISRC Pinakes has not seen: try MusicBrainz and local cached service links
            None => match mb_recording(&s, &uri).await {
                Some(m) => {
                    let mut it = bare_item(&uri);
                    it.title = Some(m.title);
                    it.artist = Some(m.artist).filter(|a| !a.is_empty());
                    it.kind = "track".into();
                    {
                        let lib = s.library.lock().expect("library poisoned");
                        it.entry_uris = crate::song_identity::cached_service_urls_for(&lib, &uri);
                    }
                    (it, None, None, m.length_ms.map(|l| l / 1000))
                }
                None if s.source_enabled(crate::youtube::SOURCE_ID) && youtube_video_id(&uri).is_some() => {
                    let mut it = bare_item(&uri);
                    it.kind = "track".into();
                    (it, None, None, None)
                }
                None if uri.starts_with("https://musicbrainz.org/isrc/")
                    || uri.starts_with("https://musicbrainz.org/recording/") =>
                {
                    let (cached_urls, meta) = {
                        let lib = s.library.lock().expect("library poisoned");
                        (
                            crate::song_identity::cached_service_urls_for(&lib, &uri),
                            crate::song_identity::cached_link_identity(&lib, &uri).meta,
                        )
                    };
                    if cached_urls.is_empty() && !uri.starts_with("https://musicbrainz.org/isrc/") {
                        return Err(ApiError::not_found(
                            "neither Pinakes nor a connected service knows this link",
                        ));
                    }
                    used_local_id_fallback = true;
                    let mut it = bare_item(&uri);
                    it.kind = "track".into();
                    it.entry_uris = cached_urls;
                    if let Some(m) = meta {
                        it.title = m.title;
                        it.artist = m.artist;
                        it.album = m.album;
                        it.image = m.image;
                        (it, None, None, m.duration_ms.map(|ms| ms / 1000))
                    } else {
                        (it, None, None, None)
                    }
                }
                None => {
                    return Err(ApiError::not_found(
                        "neither Pinakes nor a connected service knows this link",
                    ))
                }
            },
        },
    };
    let mut it = it;
    let mut res = resolve(&service_access(&s), &it, album_id);
    // Nothing plays it yet: find it on the connected services by its ISRC (MusicBrainz first)
    if res.plays_from.is_none() && album_id.is_none() {
        let isrc = match uri.strip_prefix("https://musicbrainz.org/isrc/") {
            Some(i) => Some(i.trim_end_matches('/').to_ascii_uppercase()),
            None => mb_recording(&s, &uri)
                .await
                .and_then(|m| m.isrcs.into_iter().next()),
        };
        if let Some(isrc) = isrc {
            let order = crate::play_from::global_order(&s.library.lock().expect("library poisoned"));
            it.also_on
                .extend(isrc_versions_for(&s, &isrc, &[], &order, None).await);
            res = resolve(&service_access(&s), &it, album_id);
        }
    }
    if used_local_id_fallback && res.plays_from.is_none() && res.connect.is_empty() && res.preview.is_none() {
        return Err(ApiError::not_found(
            "neither Pinakes nor a connected service knows this link",
        ));
    }
    let mut plan = PlayPlan {
        uri: it.uri.clone(),
        plays_from: res.plays_from.clone(),
        track_ids: Vec::new(),
        items: Vec::new(),
        spotify_uris: Vec::new(),
        connect: res.connect.clone(),
        preview: res.preview.as_ref().map(|(p, _)| p.clone()),
    };
    match (&res.plays_from, &res.link) {
        (Some(p), _) if p.service == "library" => {
            if p.kind == "album" {
                let lib = s.library.lock().expect("library poisoned");
                plan.track_ids = lib
                    .album_tracks(p.id.parse().unwrap_or(0))
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|t| t.id.map(|i| i.0))
                    .collect();
            } else if let Some(id) = it.in_library.as_ref().and_then(|t| t.id) {
                plan.track_ids = vec![id.0];
            }
        }
        (Some(p), Some(l)) if p.mode == "connect" => {
            plan.spotify_uris = vec![format!("spotify:{}:{}", l.kind, l.id)];
        }
        (Some(_), Some(l)) => {
            plan.items = expand_link(&s, l, &it, album_name, duration).await?;
        }
        _ => {
            if plan.plays_from.is_none() && album_id.is_none() && s.source_enabled(crate::youtube::SOURCE_ID)
            {
                if let Some(vid) = youtube_video_id(&uri) {
                    let mode = if crate::ytdlp::zones_on(&s) {
                        "full"
                    } else {
                        "browser"
                    };
                    let label = if mode == "browser" {
                        "YouTube · in this browser"
                    } else {
                        "YouTube"
                    };
                    plan.plays_from = Some(PlaysFrom {
                        service: "youtube".into(),
                        kind: "track".into(),
                        id: format!("track:{vid}"),
                        label: label.into(),
                        url: Some(uri.clone()),
                        mode: mode.into(),
                    });
                    plan.items = vec![pm_zones::QueueItem {
                        id: 0,
                        uri: format!("{}{vid}", crate::youtube::VIDEO_URI_PREFIX),
                        title: it.title.clone(),
                        artist: it.artist.clone(),
                        album: album_name,
                        album_id: it.album_id.clone(),
                        duration_ms: duration.map(|d| d * 1000),
                        image: it.image.clone(),
                        limit: None,
                        by: None,
                        reason: None,
                    }];
                }
            }
        }
    }
    Ok(Json(plan))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DescribeMode {
    CachedOnly,
    NoPinakes,
    Full,
}

/// Streaming service URLs that hold private/personal scope (playlists, mixes, private Pubky
/// paths, search links): never sent to Pinakes and never stored in the shared `describe2.*` cache.
fn is_personal_url(u: &str) -> bool {
    let t = u.trim();
    if crate::activity::is_search_link(t) {
        return true;
    }
    let Ok(parsed) = url::Url::parse(t) else {
        return false;
    };
    if parsed.scheme() == "pubky" && parsed.path().contains("/priv/") {
        return true;
    }
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    let bare = host
        .trim_start_matches("www.")
        .trim_start_matches("open.")
        .trim_start_matches("play.")
        .trim_start_matches("listen.")
        .trim_start_matches("music.")
        .trim_start_matches("m.");
    let streaming = matches!(
        bare,
        "tidal.com"
            | "qobuz.com"
            | "spotify.com"
            | "deezer.com"
            | "youtube.com"
            | "youtu.be"
            | "soundcloud.com"
            | "bandcamp.com"
            | "apple.com"
    ) || bare.ends_with(".bandcamp.com");
    if !streaming {
        return false;
    }
    let segs = parsed.path_segments().into_iter().flatten().any(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "playlist"
                | "playlists"
                | "mix"
                | "mixes"
                | "library"
                | "collection"
                | "collections"
                | "favorites"
                | "favourites"
        )
    });
    segs || parsed.query_pairs().any(|(k, _)| k == "list")
}

fn personal_service_of(u: &str) -> Option<&'static str> {
    if let Some(l) = service_link(u, false) {
        return crate::access::PER_PERSON
            .contains(&l.service)
            .then_some(l.service);
    }
    let parsed = url::Url::parse(u.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let bare = host
        .trim_start_matches("www.")
        .trim_start_matches("open.")
        .trim_start_matches("play.")
        .trim_start_matches("listen.");
    match bare {
        "tidal.com" => Some("tidal"),
        "qobuz.com" => Some("qobuz"),
        "spotify.com" => Some("spotify"),
        _ => None,
    }
}

fn caller_account_tag(lib: &Library, who: &crate::accounts::Who, svc: &str) -> Option<String> {
    match svc {
        "qobuz" => crate::qobuz::account_tag(lib, who),
        "tidal" => crate::tidal::account_tag(lib, who),
        "spotify" => crate::spotify::account_tag(lib, who),
        _ => None,
    }
}

fn personal_describe_key(lib: &Library, who: &crate::accounts::Who, svc: &str, u: &str) -> Option<String> {
    let acct = caller_account_tag(lib, who, svc)?;
    match who {
        crate::accounts::Who::Owner => Some(format!("describe2.owner.{svc}.{acct}.{u}")),
        crate::accounts::Who::Listener(z) => Some(format!(
            "{}{}.describe2.own.{svc}.{acct}.{u}",
            crate::accounts::PERSON_PREFIX,
            z.trim_start_matches("pubky")
        )),
        crate::accounts::Who::ListenerOnNode(z) => Some(format!(
            "{}{}.describe2.node.{svc}.{acct}.{u}",
            crate::accounts::PERSON_PREFIX,
            z.trim_start_matches("pubky")
        )),
        crate::accounts::Who::Nobody => None,
    }
}

fn is_shared_cacheable(u: &str, it: &DiscoverItem) -> bool {
    if is_personal_url(u) {
        return false;
    }
    if it.kind == "playlist" && (it.pinakes_id.is_none() || post_author_of(Some(u), it).is_none()) {
        return false;
    }
    true
}

pub(crate) fn local_cached_describe_for(
    lib: &Library,
    who: &crate::accounts::Who,
    u: &str,
    now: i64,
    enforce_ttl: bool,
) -> Option<DiscoverItem> {
    let decode = |raw: String| -> Option<DiscoverItem> {
        let (at, mut it) = serde_json::from_str::<(i64, DiscoverItem)>(&raw).ok()?;
        if enforce_ttl {
            let ttl = if it.pinakes_id.is_some() { 86_400 } else { 600 };
            if now - at >= ttl {
                return None;
            }
        }
        if only_the_site(u, it.title.as_deref()) {
            it.title = None;
        }
        Some(it)
    };
    if let Some(svc) = personal_service_of(u) {
        if let Some(pkey) = personal_describe_key(lib, who, svc, u) {
            if let Some(it) = lib.get_setting(&pkey).ok().flatten().and_then(decode) {
                return Some(it);
            }
        }
    }
    if is_personal_url(u) {
        return None;
    }
    let it = lib
        .get_setting(&format!("describe2.{u}"))
        .ok()
        .flatten()
        .and_then(decode)?;
    if !is_shared_cacheable(u, &it) {
        return None;
    }
    if matches!(
        who,
        crate::accounts::Who::Listener(_) | crate::accounts::Who::ListenerOnNode(_)
    ) && it.pinakes_id.is_none()
    {
        return None;
    }
    Some(it)
}

/// `POST /v1/discover/describe {uris}`: a proper row for each music URL
/// that is not in the library (bookmarks, playlist items, history): title,
/// artist, cover and where it plays from. Pinakes answers in one batch; links
/// it has not seen ask the provider's own API for that id (TIDAL, Deezer,
/// Spotify). A URL is never used as a name: unknown titles stay empty.
/// Cached a day per URL.
pub(crate) async fn describe(
    State(s): State<Arc<NodeState>>,
    Json(req): Json<DescribeRequest>,
) -> ApiResult<Vec<DiscoverItem>> {
    let mode = if req.cached_only {
        DescribeMode::CachedOnly
    } else {
        DescribeMode::Full
    };
    let rows = describe_uris_with(&s, &req.uris, mode).await;
    if mode == DescribeMode::Full {
        crate::song_sources::look_up_later(&s, &rows);
    }
    Ok(Json(rows))
}

fn miss_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>> {
    static M: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>> =
        std::sync::OnceLock::new();
    M.get_or_init(Default::default)
}

/// Shared cached Pinakes `/lookup` helper used by both `describe_uris` and
/// `describe_pinakes_cached`. When `budget` is `Some`, bounds the Pinakes request to that
/// duration and remembers misses for 5 minutes so repeated smart evaluations stay fast.
async fn pinakes_cached_lookup(
    s: &Arc<NodeState>,
    uris: &[String],
    budget: Option<std::time::Duration>,
    remember_misses: bool,
) -> (std::collections::HashMap<String, DiscoverItem>, Vec<String>, i64) {
    let now = pm_library::db::now_unix();
    let cache_key = |u: &str| format!("describe2.{u}");
    let mut found: std::collections::HashMap<String, DiscoverItem> = Default::default();
    let mut missed_recently: std::collections::HashSet<String> = Default::default();
    if remember_misses {
        let mut misses = miss_cache().lock().expect("miss cache");
        misses.retain(|_, at| at.elapsed() < std::time::Duration::from_secs(300));
        for u in uris {
            if misses.contains_key(u) {
                missed_recently.insert(u.clone());
            }
        }
    }
    let who = crate::accounts::asking();
    {
        let acc = service_access(s);
        let lib = s.library.lock().expect("library poisoned");
        for u in uris {
            if let Some(mut it) = local_cached_describe_for(&lib, &who, u, now, true) {
                let res = resolve(&acc, &it, None);
                it.plays_from = res.plays_from;
                it.connect = res.connect;
                found.insert(u.clone(), it);
            }
        }
    }
    // Personal URLs and import search links never leave the node for Pinakes.
    let missing: Vec<String> = uris
        .iter()
        .filter(|u| !found.contains_key(*u) && !missed_recently.contains(*u) && !is_personal_url(u))
        .cloned()
        .collect();
    let mut fresh: Vec<(String, DiscoverItem)> = Vec::new();
    let mut answered = false;
    let lookup_started = std::time::Instant::now();
    if !missing.is_empty() {
        if let Some(d) = s.discovery() {
            let fut = d.pinakes().lookup(&missing);
            let res = match budget {
                Some(b) => match tokio::time::timeout(b, fut).await {
                    Ok(Ok(cards)) => Some(cards),
                    Ok(Err(e)) => {
                        tracing::debug!("describe: pinakes lookup: {e}");
                        None
                    }
                    Err(_) => {
                        tracing::debug!("pinakes lookup timed out after {b:?}");
                        None
                    }
                },
                None => match fut.await {
                    Ok(cards) => Some(cards),
                    Err(e) => {
                        tracing::debug!("describe: pinakes lookup: {e}");
                        None
                    }
                },
            };
            if let Some(cards) = res {
                answered = true;
                let acc = service_access(s);
                let lib = s.library.lock().expect("library poisoned");
                let norm = |u: &str| {
                    u.trim()
                        .trim_end_matches('/')
                        .replace("://www.", "://")
                        .replace("://open.", "://")
                        .replace("://play.", "://")
                        .replace("://listen.", "://")
                        .to_lowercase()
                        .replace("tidal.com/browse/", "tidal.com/")
                };
                for u in &missing {
                    let u_norm = norm(u);
                    let u_svc = service_link(u, false);
                    let Some(card) = cards.iter().find(|c| {
                        c.is_ok()
                            && (norm(&c.uri) == u_norm
                                || u_svc
                                    .as_ref()
                                    .zip(service_link(&c.uri, false).as_ref())
                                    .is_some_and(|(a, b)| {
                                        a.service == b.service && a.kind == b.kind && a.id == b.id
                                    }))
                    }) else {
                        continue;
                    };
                    let it = match MusicUri::parse(u).or_else(|_| MusicUri::parse(&card.uri)) {
                        Ok(uri) => {
                            let di = DiscoveredItem {
                                uri,
                                card: card.clone(),
                                taggers: None,
                            };
                            item(&acc, &lib, &di)
                        }
                        Err(_) => card_item(&acc, &lib, card),
                    };
                    let meta = crate::song_identity::CachedLinkMeta {
                        title: card_title(card),
                        artist: card.artist_hint(),
                        album: card.album.clone(),
                        album_id: None,
                        image: card.image.clone(),
                        duration_ms: pm_pubky::song_identity::card_duration_ms(card),
                    };
                    crate::song_identity::save_card_identity(&lib, u, card, Some(&meta));
                    crate::song_identity::keep_card_links(&lib, u, card, &card.also_on);
                    if !card.uri.is_empty() && card.uri != *u {
                        crate::song_identity::save_card_identity(&lib, &card.uri, card, Some(&meta));
                    }
                    fresh.push((u.clone(), it));
                }
            }
        }
    }
    if remember_misses && answered {
        let now_inst = std::time::Instant::now();
        let mut misses = miss_cache().lock().expect("miss cache");
        for u in &missing {
            if !fresh.iter().any(|(x, _)| x == u) {
                misses.insert(u.clone(), now_inst);
            }
        }
    }
    if !fresh.is_empty() {
        // Pinakes MusicPlaylist cards may omit artist; resolve the Pubky post author via Nexus
        // (respecting any caller budget) so shared collections display their creator before caching.
        let rem_budget = budget.map(|b| b.saturating_sub(lookup_started.elapsed()));
        let author_lookup_failed = resolve_playlist_authors(
            s,
            fresh.iter_mut().map(|(u, it)| (Some(u.as_str()), it)).collect(),
            rem_budget,
        )
        .await;
        let lib = s.library.lock().expect("library poisoned");
        for (u, it) in &fresh {
            // Do not cache an incomplete shared-collection card for 24 h when Nexus failed or timed out.
            if author_lookup_failed
                && it.artist.is_none()
                && it.kind == "playlist"
                && post_author_of(Some(u), it).is_some()
            {
                continue;
            }
            if let Ok(j) = serde_json::to_string(&(now, it)) {
                let _ = lib.set_setting(&cache_key(u), &j);
            }
        }
    }
    for (u, it) in &fresh {
        found.insert(u.clone(), it.clone());
    }
    (found, missing, now)
}

/// Pinakes-only bounded description of URIs (smart collections with a network reach): no provider
/// HTTP calls, no MusicBrainz pacing, no crawl queue; respects `budget` total and caches misses for
/// 5 minutes.
pub(crate) async fn describe_pinakes_cached(
    s: &Arc<NodeState>,
    uris: &[String],
    budget: std::time::Duration,
) -> std::collections::HashMap<String, DiscoverItem> {
    let mut clean: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = Default::default();
    for u in uris {
        let t = u.trim();
        if !t.is_empty() && seen.insert(t.to_string()) {
            clean.push(t.to_string());
        }
    }
    if clean.is_empty() {
        return Default::default();
    }
    pinakes_cached_lookup(s, &clean, Some(budget), true).await.0
}

/// What the node wrote down about links it looked up before, at any age and without asking
/// anyone: enough to name a song. (Not whose library song it was then: that may have gone.)
pub(crate) fn described_before(
    lib: &pm_library::Library,
    uris: &[&str],
) -> std::collections::HashMap<String, DiscoverItem> {
    let who = crate::accounts::asking();
    let mut found = std::collections::HashMap::new();
    for u in uris {
        if let Some(mut it) =
            local_cached_describe_for(lib, &who, u.trim(), 0, false).filter(|it| it.title.is_some())
        {
            it.in_library = None;
            it.plays_from = None;
            it.connect.clear();
            found.insert((*u).to_string(), it);
        }
    }
    found
}

/// What the node wrote down ([`described_before`]) about a song found by its suggested tags, under
/// any of its addresses; asks nobody. `None`: its name is not known here, and a list leaves it out
/// until it is, because an address is no title.
pub(crate) fn kept_name(
    lib: &pm_library::Library,
    m: &pm_library::suggested_tags::WantedTagMatch,
) -> Option<DiscoverItem> {
    use pm_library::suggested_tags::{isrc_uri, recording_uri};
    let ids = [
        m.isrc.as_deref().and_then(isrc_uri),
        m.recording_mbid.as_deref().map(recording_uri),
    ];
    // A queue or the history has a service's song by its queue address (`tidal:track:1`)
    let played = m.uris.iter().filter_map(|u| playable_uri(u));
    m.uris
        .iter()
        .cloned()
        .chain(played)
        .chain(ids.into_iter().flatten())
        .find_map(|u| described_before(lib, &[&u]).remove(&u))
}

/// The rows behind [`describe`], one per URL in order (at most 500).
pub(crate) async fn describe_uris(s: &Arc<NodeState>, uris: &[String]) -> Vec<DiscoverItem> {
    describe_uris_with(s, uris, DescribeMode::Full).await
}

/// Same local cache and own-service enrichment as [`describe_uris`], without ever querying
/// Pinakes or queuing background Pinakes reads for personal URIs.
pub(crate) async fn describe_uris_no_pinakes(s: &Arc<NodeState>, uris: &[String]) -> Vec<DiscoverItem> {
    describe_uris_with(s, uris, DescribeMode::NoPinakes).await
}

async fn describe_uris_with(s: &Arc<NodeState>, uris: &[String], mode: DescribeMode) -> Vec<DiscoverItem> {
    let uris: Vec<String> = uris
        .iter()
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
        .take(500)
        .collect();
    let who = crate::accounts::asking();
    if mode == DescribeMode::CachedOnly {
        let now = pm_library::db::now_unix();
        let acc = service_access(s);
        let lib = s.library.lock().expect("library poisoned");
        return uris
            .iter()
            .map(|u| {
                let mut it =
                    local_cached_describe_for(&lib, &who, u, now, true).unwrap_or_else(|| bare_item(u));
                let res = resolve(&acc, &it, None);
                it.plays_from = res.plays_from;
                it.connect = res.connect;
                it
            })
            .collect();
    }
    let (mut found, missing, now) = if mode == DescribeMode::Full {
        pinakes_cached_lookup(s, &uris, None, false).await
    } else {
        let now = pm_library::db::now_unix();
        let lib = s.library.lock().expect("library poisoned");
        let mut hit = std::collections::HashMap::new();
        let mut miss = Vec::new();
        for u in &uris {
            if let Some(it) = local_cached_describe_for(&lib, &who, u, now, true) {
                hit.insert(u.clone(), it);
            } else {
                miss.push(u.clone());
            }
        }
        (hit, miss, now)
    };
    let mut fresh: Vec<(String, DiscoverItem)> = Vec::new();
    let mut unknown_to_pinakes = Vec::new();
    for u in &missing {
        if found.contains_key(u) {
            continue;
        }
        if mode == DescribeMode::Full && !is_personal_url(u) {
            unknown_to_pinakes.push(u.clone());
        }
        if let Some(it) = describe_from_provider(s, u).await {
            fresh.push((u.clone(), it));
        }
    }
    // A Qobuz card without a name (its page says only the service's): Qobuz names it, a few per
    // call and together no longer than one slow answer; the others keep their link for now
    let nameless: Vec<(String, DiscoverItem)> = uris
        .iter()
        .filter_map(|u| Some((u.clone(), found.get(u)?.clone())))
        .filter(|(u, it)| it.title.is_none() && service_link(u, false).is_some_and(|l| l.service == "qobuz"))
        .take(20)
        .collect();
    let mut named = futures_util::stream::iter(
        nameless
            .into_iter()
            .map(|(u, mut it)| async move { name_from_service(s, &mut it).await.then_some((u, it)) }),
    )
    .buffer_unordered(6);
    let until = tokio::time::Instant::now() + std::time::Duration::from_secs(6);
    while let Ok(Some(one)) = tokio::time::timeout_at(until, named.next()).await {
        fresh.extend(one);
    }
    drop(named);
    // Ask Pinakes to read them (paced), so their groups and tags come next time.
    if mode == DescribeMode::Full && !unknown_to_pinakes.is_empty() {
        crate::pinakes_reader::resolve_later(s, unknown_to_pinakes);
    }
    {
        let lib = s.library.lock().expect("library poisoned");
        for (u, it) in &fresh {
            let key_opt = if let Some(svc) = personal_service_of(u) {
                personal_describe_key(&lib, &who, svc, u)
            } else if is_shared_cacheable(u, it) {
                Some(format!("describe2.{u}"))
            } else {
                None
            };
            if let Some(key) = key_opt {
                if let Ok(j) = serde_json::to_string(&(now, it)) {
                    let _ = lib.set_setting(&key, &j);
                }
            }
        }
    }
    found.extend(fresh);
    let acc = service_access(s);
    {
        let lib = s.library.lock().expect("library poisoned");
        let order = crate::play_from::global_order(&lib);
        for (u, it) in &mut found {
            let ident = crate::song_identity::cached_link_identity(&lib, u);
            fill_name(it, ident.meta);
            if it.in_library.is_none() && it.kind == "track" {
                if let Some(t) = crate::song_identity::matching_library_tracks(&lib, u, None)
                    .into_iter()
                    .next()
                {
                    it.in_library = Some(t);
                }
            }
            if !it.entry_uris.contains(u) {
                it.entry_uris.push(u.clone());
            }
            let r = resolve_with_order(&acc, &order, it, None);
            it.plays_from = r.plays_from;
            it.connect = r.connect;
            it.sources = build_sources_from_item(&acc, &order, it);
        }
    }
    // MusicBrainz recordings nobody described: MusicBrainz names them (paced, so a few per call)
    let mut named = 0;
    for u in &uris {
        if named >= 10 || found.get(u).is_some_and(|it| it.title.is_some()) {
            continue;
        }
        if !u.starts_with("https://musicbrainz.org/recording/") {
            continue;
        }
        named += 1;
        if let Some(m) = mb_recording(s, u).await {
            let it = found.entry(u.clone()).or_insert_with(|| bare_item(u));
            it.title = Some(m.title);
            it.artist = Some(m.artist).filter(|a| !a.is_empty());
            it.kind = "track".into();
        }
    }
    let mut out: Vec<DiscoverItem> = uris
        .iter()
        .map(|u| {
            found.remove(u).unwrap_or_else(|| DiscoverItem {
                versions: 0,
                uri: u.clone(),
                title: None,
                artist: None,
                description: None,
                image: None,
                taggers: None,
                in_library: None,
                kind: "other".into(),
                site: site_of(u),
                pinakes_id: None,
                group_size: None,
                group_id: None,
                playable: None,
                also_on: Vec::new(),
                page: Some(u.clone()),
                plays_from: None,
                connect: Vec::new(),
                ..Default::default()
            })
        })
        .collect();
    crate::song_sources::add_to_rows(s, &mut out);
    out
}

/// The service a URL belongs to, as people say it (shared with phone mode via `pm_sources::pages`).
pub(crate) fn site_of(u: &str) -> Option<String> {
    pm_sources::pages::site_of(u)
}

/// One URL through its own provider's API (no Pinakes card yet).
pub(crate) async fn describe_from_provider(s: &NodeState, u: &str) -> Option<DiscoverItem> {
    use crate::streaming::StreamingService;
    let l = service_link(u, true)?;
    let acc = service_access(s);
    let svc: Box<dyn StreamingService> = match (l.service, access(&acc, l.service)) {
        ("tidal", Access::Full) => Box::new(crate::tidal::Tidal),
        ("qobuz", Access::Full) => Box::new(crate::qobuz::Qobuz),
        ("jamendo", Access::Full) => Box::new(crate::jamendo::Jamendo),
        ("archive", Access::Full) => Box::new(crate::archive::InternetArchive),
        ("audius", Access::Full) => Box::new(crate::audius::Audius),
        ("deezer", _) => Box::new(crate::deezer::Deezer),
        ("spotify", Access::External) => Box::new(crate::spotify::Spotify),
        _ => return None,
    };
    let mut isrc = None;
    let (src_title, src_creator, src_image, tracks) = if l.kind == "artist" {
        // Only the name and the picture are wanted: TIDAL's artist page reads up to 500 releases
        // for them, its artist list one call
        if l.service == "tidal" {
            let a = crate::tidal::artist_hits(s, std::slice::from_ref(&l.id))
                .await
                .ok()?
                .into_iter()
                .next()?;
            (a.title, None, a.image, Vec::new())
        } else if l.service == "qobuz" {
            let a = crate::qobuz::item_quietly(s, &svc_item_id(&l)).await.ok()?;
            (a.title, None, a.image, Vec::new())
        } else {
            let a = svc.artist(s, &svc_item_id(&l)).await.ok()?;
            (a.name, None, a.image, Vec::new())
        }
    } else {
        // (a name is never worth a sign-in: a refusal here changes nothing at Qobuz's)
        let src = if l.service == "qobuz" && l.kind == "track" {
            crate::qobuz::track_quietly(s, &l.id).await.map(|(src, i)| {
                isrc = i;
                src
            })
        } else if l.service == "qobuz" {
            crate::qobuz::item_quietly(s, &svc_item_id(&l)).await
        } else {
            svc.item(s, &svc_item_id(&l)).await
        }
        .ok()?;
        (src.title, src.creator, src.image, src.tracks)
    };
    // A track link's item is its album; the song is its one track
    let song = (l.kind == "track" && tracks.len() == 1).then(|| &tracks[0]);
    let mut it = DiscoverItem {
        versions: 0,
        uri: u.to_string(),
        title: song
            .map(|t| t.title.clone())
            .or_else(|| (!src_title.trim().is_empty()).then_some(src_title)),
        artist: song.and_then(|t| t.artist.clone()).or(src_creator),
        album: song.and_then(|t| t.album.clone()),
        album_id: song.and_then(|t| t.album_url.as_deref()).map(page_id),
        description: None,
        image: song.and_then(|t| t.image.clone()).or(src_image),
        taggers: None,
        in_library: None,
        kind: l.kind.to_string(),
        site: site_of(u),
        pinakes_id: None,
        group_size: None,
        group_id: None,
        playable: playable_uri(u),
        also_on: Vec::new(),
        page: Some(u.to_string()),
        plays_from: None,
        connect: Vec::new(),
        ..Default::default()
    };
    let r = resolve(&acc, &it, None);
    it.plays_from = r.plays_from;
    it.connect = r.connect;
    if l.kind == "track" {
        let lib = s.library.lock().expect("library poisoned");
        crate::song_identity::save_link_identity(
            &lib,
            u,
            isrc.as_deref(),
            None,
            Some(&crate::song_identity::CachedLinkMeta {
                title: it.title.clone(),
                artist: it.artist.clone(),
                album: it.album.clone(),
                album_id: it.album_id.clone(),
                image: it.image.clone(),
                duration_ms: song.and_then(|t| t.duration_ms),
            }),
        );
    }
    Some(it)
}

/// What MusicBrainz says about a recording: enough to name it and to find it by ISRC.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct MbRecording {
    pub title: String,
    pub artist: String,
    pub isrcs: Vec<String>,
    pub length_ms: Option<u64>,
}

/// A MusicBrainz recording link looked up in MusicBrainz (cached 30 days; a miss for a day).
/// `None` for other links, without a contact, or when MusicBrainz does not answer.
pub(crate) async fn mb_recording(s: &NodeState, uri: &str) -> Option<MbRecording> {
    let raw = uri
        .strip_prefix("https://musicbrainz.org/recording/")?
        .trim_end_matches('/');
    let mbid = pm_model::Mbid::parse(raw).ok()?;
    let key = format!("mb.recording.{mbid}");
    let now = pm_library::db::now_unix();
    let cached = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(&key)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str::<(i64, Option<MbRecording>)>(&j).ok());
    if let Some((at, r)) = cached {
        let ttl = if r.is_some() { 30 * 86_400 } else { 86_400 };
        if now - at < ttl {
            return r;
        }
    }
    let contact = s.contact();
    if contact.is_empty() {
        return None;
    }
    let mut cfg = pm_library::musicbrainz::MusicBrainzConfig::new(contact);
    cfg.base_url = s.mb_base.read().expect("mb lock").clone();
    let mb = pm_library::musicbrainz::MusicBrainzClient::new(cfg).ok()?;
    let found = match mb.recording_by_mbid(mbid).await {
        Ok(r) => r.map(|r| MbRecording {
            title: r.title,
            artist: r
                .artists
                .iter()
                .map(|(_, n)| n.as_str())
                .collect::<Vec<_>>()
                .join(", "),
            isrcs: r.isrcs.iter().map(|i| i.to_string()).collect(),
            length_ms: r.length_ms,
        }),
        Err(e) => {
            tracing::debug!(%mbid, "musicbrainz recording: {e}");
            return None;
        }
    };
    if let Ok(j) = serde_json::to_string(&(now, &found)) {
        let _ = s.library.lock().expect("library poisoned").set_setting(&key, &j);
    }
    found
}

/// The recording an ISRC names in MusicBrainz (the first one), looked up like [`mb_recording`].
pub(crate) async fn mb_recording_for_isrc(s: &NodeState, isrc: &str) -> Option<MbRecording> {
    let isrc = pm_model::Isrc::parse(isrc).ok()?;
    let key = format!("mb.isrc.{isrc}");
    let now = pm_library::db::now_unix();
    let cached = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(&key)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str::<(i64, Option<String>)>(&j).ok());
    let mbid = match cached {
        Some((at, m)) if now - at < 30 * 86_400 => m,
        _ => {
            let contact = s.contact();
            if contact.is_empty() {
                return None;
            }
            let mut cfg = pm_library::musicbrainz::MusicBrainzConfig::new(contact);
            cfg.base_url = s.mb_base.read().expect("mb lock").clone();
            let mb = pm_library::musicbrainz::MusicBrainzClient::new(cfg).ok()?;
            let recs = mb.recordings_by_isrc(&isrc).await.ok()?;
            let strs: Vec<String> = recs.iter().map(|m| m.to_string().to_lowercase()).collect();
            let m = pm_pubky::song_identity::unambiguous_recording(&strs);
            let lib = s.library.lock().expect("library poisoned");
            crate::song_identity::save_isrc_recordings(&lib, &isrc.to_string(), &strs);
            if let Ok(j) = serde_json::to_string(&(now, &m)) {
                let _ = lib.set_setting(&key, &j);
            }
            m
        }
    }?;
    mb_recording(s, &format!("https://musicbrainz.org/recording/{mbid}")).await
}

/// The item's tracks on the connected services, found by ISRC (one per service, in the person's
/// play order). Qobuz is asked only while nothing before it in the order has the song: its search
/// is one request a song on the person's own sign-in, and `lookups` says how many a collection may
/// still make.
pub(crate) async fn isrc_versions_for(
    s: &NodeState,
    isrc: &str,
    skip: &[&str],
    order: &[String],
    lookups: Option<&crate::qobuz::Lookups>,
) -> Vec<Version> {
    let acc = service_access(s);
    let mut out = Vec::new();
    for svc in order.iter().map(String::as_str).filter(|o| !skip.contains(o)) {
        let found = match (svc, access(&acc, svc)) {
            ("tidal", Access::Full) => crate::tidal::isrc_versions(s, isrc).await,
            ("qobuz", Access::Full) if out.is_empty() => {
                match crate::qobuz::isrc_versions_within(s, isrc, lookups).await {
                    Some(found) => found,
                    None => continue,
                }
            }
            ("spotify", Access::External) => crate::spotify::isrc_versions(s, isrc).await,
            _ => continue,
        };
        match found {
            Ok(v) => out.extend(v.into_iter().take(1)),
            Err(e) => tracing::debug!(%isrc, svc, "looking a song up by its ISRC: {}", e.message),
        }
    }
    out
}

/// An album's tracklist (a release, or the first release of a release
/// group) or an artist's albums, from MusicBrainz.
pub(crate) async fn musicbrainz_contents(
    s: &NodeState,
    kind: &str,
    mbid: &str,
) -> (Vec<ItemTrack>, Vec<ItemAlbum>, Option<Catalogue>) {
    let contact = s.contact();
    if contact.is_empty() || pm_model::Mbid::parse(mbid).is_err() {
        return (Vec::new(), Vec::new(), None);
    }
    let mut cfg = pm_library::musicbrainz::MusicBrainzConfig::new(contact);
    cfg.base_url = s.mb_base.read().expect("mb lock").clone();
    let Ok(mb) = pm_library::musicbrainz::MusicBrainzClient::new(cfg) else {
        return (Vec::new(), Vec::new(), None);
    };
    let ms = |v: &serde_json::Value| v.as_u64();
    match kind {
        "album" => {
            // The MBID may name a release or a release group.
            let mut rel = mb
                .get_json(
                    &format!("release/{mbid}"),
                    &[("inc", "recordings artist-credits")],
                )
                .await
                .ok()
                .flatten();
            if rel.is_none() {
                if let Some(g) = mb
                    .get_json(&format!("release-group/{mbid}"), &[("inc", "releases")])
                    .await
                    .ok()
                    .flatten()
                {
                    if let Some(first) = g["releases"]
                        .as_array()
                        .and_then(|a| a.first())
                        .and_then(|r| r["id"].as_str())
                    {
                        rel = mb
                            .get_json(
                                &format!("release/{first}"),
                                &[("inc", "recordings artist-credits")],
                            )
                            .await
                            .ok()
                            .flatten();
                    }
                }
            }
            let Some(rel) = rel else {
                return (Vec::new(), Vec::new(), None);
            };
            let credit = |v: &serde_json::Value| {
                v["artist-credit"].as_array().map(|a| {
                    a.iter()
                        .map(|c| {
                            format!(
                                "{}{}",
                                c["name"].as_str().unwrap_or(""),
                                c["joinphrase"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<String>()
                })
            };
            let album_title = rel["title"].as_str().map(str::to_string);
            let tracks = rel["media"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|m| m["tracks"].as_array().cloned().unwrap_or_default())
                .map(|t| {
                    let rec = t["recording"]["id"]
                        .as_str()
                        .map(|r| format!("https://musicbrainz.org/recording/{r}"));
                    ItemTrack {
                        no: t["position"].as_u64().map(|n| n as u32),
                        title: t["title"].as_str().unwrap_or("").to_string(),
                        artist: credit(&t["recording"])
                            .or_else(|| credit(&rel))
                            .filter(|a| !a.is_empty()),
                        duration_ms: ms(&t["length"]),
                        id: rec.as_deref().map(page_id),
                        page: rec,
                        album: album_title.clone(),
                        ..Default::default()
                    }
                })
                .collect();
            (tracks, Vec::new(), None)
        }
        "artist" => {
            // Every release group of every type, 100 a page until MusicBrainz's count (up to
            // MAX_RELEASES, and a bounded number of pages), each typed by its primary type: the
            // page sorts them into sections. Without a count, the first short page is the end.
            let max = crate::releases::MAX_RELEASES;
            let mut cat = Catalogue {
                source: "musicbrainz".into(),
                ..Default::default()
            };
            let mut albums: Vec<ItemAlbum> = Vec::new();
            let mut offset = 0usize;
            let mut reached_end = false;
            for page_no in 0..crate::releases::max_pages(100) {
                let off = offset.to_string();
                let g = match mb
                    .get_json(
                        "release-group",
                        &[("artist", mbid), ("limit", "100"), ("offset", off.as_str())],
                    )
                    .await
                {
                    Ok(Some(g)) => g,
                    // No such artist on MusicBrainz: nothing to list
                    Ok(None) if page_no == 0 => return (Vec::new(), Vec::new(), None),
                    Ok(None) => {
                        cat.error = Some("MusicBrainz stopped listing the release groups".into());
                        break;
                    }
                    // Said, not shown as "no releases"
                    Err(e) => {
                        cat.error = Some(format!("MusicBrainz: {e}"));
                        break;
                    }
                };
                cat.total = g["release-group-count"].as_u64().or(cat.total);
                let groups = g["release-groups"].as_array().cloned().unwrap_or_default();
                offset += groups.len();
                for x in &groups {
                    if albums.len() == max {
                        cat.truncated = true;
                        break;
                    }
                    let (Some(id), Some(title)) = (x["id"].as_str(), x["title"].as_str()) else {
                        continue;
                    };
                    let page = format!("https://musicbrainz.org/release-group/{id}");
                    if albums.iter().any(|a| a.page == page) {
                        continue;
                    }
                    albums.push(ItemAlbum {
                        id: page_id(&page),
                        title: title.to_string(),
                        year: x["first-release-date"]
                            .as_str()
                            .and_then(|d| d.get(..4))
                            .and_then(|y| y.parse().ok()),
                        image: Some(format!(
                            "https://coverartarchive.org/release-group/{id}/front-250"
                        )),
                        page,
                        upc: None,
                        release: crate::releases::musicbrainz(x),
                    });
                }
                if cat.truncated {
                    break;
                }
                let more = match cat.total {
                    Some(t) => (offset as u64) < t,
                    None => groups.len() >= 100,
                };
                if !more {
                    reached_end = true;
                    break;
                }
                if groups.is_empty() {
                    cat.error = Some(format!(
                        "MusicBrainz listed {offset} of its {} release groups",
                        cat.total.unwrap_or(0)
                    ));
                    break;
                }
                if albums.len() == max {
                    cat.truncated = true;
                    break;
                }
            }
            if !reached_end && cat.error.is_none() {
                cat.truncated = true;
            }
            crate::releases::sort_albums(&mut albums);
            cat.complete = cat.error.is_none() && !cat.truncated && reached_end;
            (Vec::new(), albums, Some(cat))
        }
        _ => (Vec::new(), Vec::new(), None),
    }
}

/// `GET /v1/discover/contents?uri=…`: an item's songs (albums) or albums and
/// top songs (artists), from the service it plays from (Deezer previews when
/// nothing full is connected). Cached six hours per link.
pub(crate) async fn contents(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<ItemContents> {
    let Some(uri) = q.uri.clone().filter(|u| !u.trim().is_empty()) else {
        return Err(ApiError::bad_request("uri is required"));
    };
    Ok(Json(load_external(&s, uri.trim()).await.contents))
}

/// Everything known about a music link that is not a library page: the
/// item, its Pinakes card (or the provider's data while Pinakes reads it),
/// and its contents.
pub(crate) struct External {
    pub it: DiscoverItem,
    pub album_id: Option<i64>,
    pub card: Option<pm_pubky::pinakes::ResourceDetail>,
    pub reading: bool,
    pub contents: ItemContents,
    /// The service's list did not arrive within the budget; ask again shortly.
    pub pending: bool,
}

/// Where a listener's (or nobody's) item-page contents are kept: `item.contents.<tag>.<uri>`.
pub(crate) fn contents_prefix_of(tag: &str) -> String {
    format!("item.contents.{tag}.")
}

pub(crate) async fn load_external(s: &Arc<NodeState>, uri: &str) -> External {
    load_external_with(s, uri, false).await
}

/// [`load_external`]; `refresh` (the page's Retry) skips what is cached and fetches again (never
/// twice at once: while a fetch for the link is on its way, the page waits for that one).
pub(crate) async fn load_external_with(s: &Arc<NodeState>, uri: &str, refresh: bool) -> External {
    let uri = uri.trim().to_string();
    // Each person's apart: what plays in full (their own sign-ins) differs
    let who = crate::accounts::asking();
    let cache_key = if who.is_owner() {
        format!("item.contents.{uri}")
    } else {
        format!("{}{uri}", contents_prefix_of(&who.tag()))
    };
    let cached: Option<ItemContents> = {
        let lib = s.library.lock().expect("library poisoned");
        lib.get_setting(&cache_key)
            .ok()
            .flatten()
            .and_then(|j| serde_json::from_str::<(i64, ItemContents)>(&j).ok())
            // Kept a day (stored in the library, so it survives restarts): a cold page took 2.3 s.
            // A list that failed or stopped part-way is kept only briefly: polls of the page see
            // it (a slow fetch finishes after the page has answered "pending"), a later look
            // fetches again. An artist's releases kept before they carried their types (no
            // `catalogue`) are fetched again rather than shown untyped and cut off. A restricted
            // answer alone (the archive's refusal) only 10 minutes: another source connected
            // meanwhile gets its turn soon
            .filter(|(at, c)| {
                let failed = c.catalogue.as_ref().is_some_and(|k| k.error.is_some());
                let age = pm_library::db::now_unix() - at;
                if c.tracks.is_empty() && c.unavailable.is_some() {
                    return age < 600;
                }
                (if failed {
                    age < ERROR_TTL_SECS
                } else {
                    age < 24 * 3600
                }) && (!c.tracks.is_empty() || (c.kind == "artist" && (!c.albums.is_empty() || failed)))
                    && !(c.kind == "artist" && !c.albums.is_empty() && c.catalogue.is_none())
            })
            .map(|(_, c)| c)
            .filter(|_| !refresh)
    };
    let card = crate::pinakes_reader::card(s, &uri).await;
    let reading = matches!(card, crate::pinakes_reader::Card::Reading(_));
    let r = match card {
        crate::pinakes_reader::Card::Found(r) => Some(*r),
        _ => None,
    };
    let (mut it, album_id) = match &r {
        Some(r) => detail_item(s, r),
        None => match describe_from_provider(s, &uri).await {
            Some(it) => (it, None),
            None => (bare_item(&uri), None),
        },
    };
    if r.is_some() {
        fill_from_key(s, &mut it, album_id).await;
        // Jamendo's own API knows the song; Pinakes may only have the web page's title
        if service_link(&uri, false).is_some_and(|l| l.service == "jamendo") {
            if let Some(p) = describe_from_provider(s, &uri).await {
                it.title = p.title.or(it.title.take());
                it.artist = p.artist.or(it.artist.take());
                it.image = p.image.or(it.image.take());
                it.site = p.site;
            }
        }
    }
    // A card can be empty (Qobuz's public pages say nothing of the song): what was learned about
    // the link before, then the service with the person's own sign-in, then a play's own name
    name_from_here(s, &mut it);
    let song = it.kind == "track" && (it.artist.is_none() || it.image.is_none());
    if r.is_some() && (it.title.is_none() || song) {
        fill_from_service(s, &mut it).await;
    }
    name_from_plays(s, &mut it);
    let acc = service_access(s);
    let res = resolve(&acc, &it, album_id);
    let out = ItemContents {
        kind: it.kind.clone(),
        plays_from: res.plays_from.clone(),
        connect: res.connect.clone(),
        ..Default::default()
    };
    // A failed list isn't shown while a new fetch of it is on its way (after Retry): the page
    // waits for the new answer instead. A source switched off on Sources: its list, cached while
    // it was on, doesn't stand in
    let flight = format!("{}|{uri}", who.tag());
    let cached = cached.filter(|c| {
        (c.catalogue.as_ref().is_none_or(|k| k.error.is_none())
            || !in_flight().lock().expect("in flight").contains(&flight))
            && !it
                .page
                .as_deref()
                .and_then(|p| service_link(p, false))
                .is_some_and(|l| turned_off(&acc, l.service))
            && !c
                .plays_from
                .as_ref()
                .is_some_and(|p| turned_off(&acc, &p.service))
            // Only the archive refuses an item: with it off, its refusal doesn't stand either
            && !(c.unavailable.is_some() && turned_off(&acc, "archive"))
    });
    if let Some(c) = cached {
        return External {
            it,
            album_id,
            card: r,
            reading,
            contents: c,
            pending: false,
        };
    }
    // The service's tracks and albums within a budget: a cold TIDAL artist took 20–80 s (rate
    // limits waited out one request at a time). Past the budget the page answers with what it
    // has ("pending") and the fetch goes on in the background, filling the cache for the next
    // look.
    // One fetch per link at a time: a page asked again while its list is on the way answers at once
    let fresh = in_flight().lock().expect("in flight").insert(flight.clone());
    let task = fresh.then(|| {
        let (s, uri, it, r, acc, cache_key) = (
            s.clone(),
            uri.clone(),
            it.clone(),
            r.clone(),
            acc,
            cache_key.clone(),
        );
        let res = res.clone();
        let flight = flight.clone();
        crate::accounts::spawn_asking(async move {
            let c = fetch_contents(&s, &uri, &it, album_id, r.as_ref(), &acc, &res, out, &cache_key).await;
            in_flight().lock().expect("in flight").remove(&flight);
            c
        })
    });
    let done = match task {
        Some(t) => tokio::time::timeout(CONTENTS_BUDGET, t)
            .await
            .ok()
            .and_then(|r| r.ok()),
        None => None,
    };
    let (contents, pending) = match done {
        Some(c) => (c, false),
        None => (
            ItemContents {
                kind: it.kind.clone(),
                plays_from: res.plays_from.clone(),
                connect: res.connect.clone(),
                ..Default::default()
            },
            true,
        ),
    };
    External {
        it,
        album_id,
        card: r,
        reading,
        contents,
        pending,
    }
}

/// Links whose contents are being fetched right now.
fn in_flight() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static F: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    F.get_or_init(Default::default)
}

fn album_tracks_from_source(item: &crate::types::SourceItem, url: &str) -> Vec<ItemTrack> {
    let album_id = Some(page_id(url));
    item.tracks
        .iter()
        .map(|t| ItemTrack {
            no: t.track_no,
            title: t.title.clone(),
            artist: t.artist.clone().or_else(|| item.creator.clone()),
            duration_ms: t.duration_ms,
            uri: Some(t.url.clone()),
            track_id: None,
            page: page_of_queue_uri(&t.url),
            image: t.image.clone().or_else(|| item.image.clone()),
            id: page_of_queue_uri(&t.url).map(|p| page_id(&p)),
            album: Some(item.title.clone()),
            album_id: album_id.clone(),
            ..Default::default()
        })
        .collect()
}

/// Load an album's tracks straight from `service` (`tidal` or `qobuz`), never falling back to a
/// library link on Pinakes or another service's previews.
pub(crate) async fn load_album_from(
    s: &NodeState,
    service: &str,
    id: &str,
    url: &str,
    budget: std::time::Duration,
) -> Result<(Vec<ItemTrack>, PlaysFrom), ApiError> {
    use crate::streaming::StreamingService;
    if !s.source_enabled(service) {
        return Err(ApiError::new(
            axum::http::StatusCode::PRECONDITION_FAILED,
            format!("{} is off", service_name(service)),
        ));
    }
    let (svc_static, svc): (&'static str, Box<dyn StreamingService>) = match service {
        "tidal" => ("tidal", Box::new(crate::tidal::Tidal)),
        "qobuz" => ("qobuz", Box::new(crate::qobuz::Qobuz)),
        _ => return Err(ApiError::bad_request(format!("unknown album source {service}"))),
    };
    let l = ServiceLink {
        service: svc_static,
        kind: "album",
        id: id.to_string(),
        url: url.to_string(),
        tagged: false,
        own: false,
    };
    let item = match tokio::time::timeout(budget, svc.item(s, &format!("album:{id}"))).await {
        Ok(Ok(it)) => it,
        Ok(Err(e)) => return Err(e),
        Err(_) => {
            return Err(ApiError::new(
                axum::http::StatusCode::GATEWAY_TIMEOUT,
                format!("timed out reading album from {}", service_name(service)),
            ))
        }
    };
    let tracks = album_tracks_from_source(&item, url);
    if tracks.is_empty() {
        return Err(ApiError::not_found(format!(
            "no tracks returned for album on {}",
            service_name(service)
        )));
    }
    Ok((tracks, plays_from_link(&l, Access::Full)))
}

/// How long a page waits for a service's tracks and albums before answering without them.
pub(crate) const CONTENTS_BUDGET: std::time::Duration = std::time::Duration::from_millis(2500);

/// How long a list that failed or stopped part-way is kept: long enough for the page's polls to
/// get it, short enough that a later look fetches again (a complete list is kept a day).
pub(crate) const ERROR_TTL_SECS: i64 = 120;

#[allow(clippy::too_many_arguments)]
async fn fetch_contents(
    s: &Arc<NodeState>,
    uri: &str,
    it: &DiscoverItem,
    album_id: Option<i64>,
    r: Option<&pm_pubky::pinakes::ResourceDetail>,
    acc: &ServiceAccess,
    res: &Resolution,
    mut out: ItemContents,
    cache_key: &str,
) -> ItemContents {
    use crate::streaming::StreamingService;
    let _ = uri;
    // The library album: its tracks, in order.
    if let (Some(p), Some(a)) = (&res.plays_from, album_id) {
        if p.service == "library" && p.kind == "album" {
            let lib = s.library.lock().expect("library poisoned");
            out.tracks = lib
                .album_tracks(a)
                .unwrap_or_default()
                .into_iter()
                .map(|t| ItemTrack {
                    no: t.track_no,
                    artist: Some(
                        t.artists
                            .iter()
                            .map(|a| a.name.as_str())
                            .collect::<Vec<_>>()
                            .join(", "),
                    ),
                    title: t.title,
                    duration_ms: t.duration_ms,
                    uri: None,
                    track_id: t.id.map(|i| i.0),
                    page: None,
                    image: None,
                    ..Default::default()
                })
                .collect();
        }
    }
    // Otherwise the service it plays from; when that one lists nothing (Spotify
    // refusing the app, a region gap), the page's own link, then Deezer's previews.
    // For a full-access service's artist page, read its own catalogue first (the play-order
    // link on a Pinakes card with `also_on` can name another service whose discography differs).
    let own = it.page.as_deref().and_then(|p| service_link(p, false));
    let mut candidates: Vec<ServiceLink> = Vec::new();
    if let Some(l) = own
        .as_ref()
        .filter(|l| l.kind == "artist" && access(acc, l.service) == Access::Full)
    {
        candidates.push(l.clone());
    }
    candidates.extend(res.link.clone());
    if let Some(l) = own {
        candidates.push(l);
    }
    candidates.extend(
        it.also_on
            .iter()
            .filter_map(|v| service_link(&v.url, false))
            .filter(|l| l.service == "deezer" && l.kind == it.kind),
    );
    let mut tried = std::collections::HashSet::new();
    for cand in &candidates {
        if !out.tracks.is_empty() || !out.albums.is_empty() {
            break;
        }
        if !tried.insert((cand.service, cand.id.clone())) {
            continue;
        }
        let l = cand;
        // A source switched off on Sources lists nothing here either; the ones that need no
        // sign-in would otherwise answer anyway (the signed-in ones refuse by themselves)
        if matches!(l.service, "archive" | "audius" | "jamendo") && access(acc, l.service) == Access::No {
            continue;
        }
        {
            let svc: Option<Box<dyn StreamingService>> = match l.service {
                "tidal" => Some(Box::new(crate::tidal::Tidal)),
                "qobuz" => Some(Box::new(crate::qobuz::Qobuz)),
                "deezer" => Some(Box::new(crate::deezer::Deezer)),
                "spotify" => Some(Box::new(crate::spotify::Spotify)),
                // No account needed: the archive's items and Jamendo's albums list their files,
                // an Audius song is its stream
                "archive" => Some(Box::new(crate::archive::InternetArchive)),
                "jamendo" => Some(Box::new(crate::jamendo::Jamendo)),
                "audius" => Some(Box::new(crate::audius::Audius)),
                _ => None,
            };
            if let Some(svc) = svc {
                match l.kind {
                    // A song page from a service that streams by link: its one row carries the
                    // stream, so Play, the row and the browser all have something to play
                    "track" if matches!(l.service, "audius" | "archive") => {
                        if let Ok(item) = svc.item(s, &svc_item_id(l)).await {
                            out.tracks = item
                                .tracks
                                .iter()
                                .map(|t| ItemTrack {
                                    no: None,
                                    title: t.title.clone(),
                                    artist: t.artist.clone().or_else(|| item.creator.clone()),
                                    duration_ms: t.duration_ms,
                                    uri: Some(t.url.clone()),
                                    track_id: None,
                                    page: Some(l.url.clone()),
                                    image: t.image.clone().or_else(|| item.image.clone()),
                                    id: Some(page_id(&l.url)),
                                    album: t.album.clone(),
                                    album_id: t.album_url.as_deref().map(page_id),
                                    ..Default::default()
                                })
                                .collect();
                        }
                    }
                    "album" => match svc.item(s, &svc_item_id(l)).await {
                        // The archive says an item is restricted: noted for the page; the next
                        // candidate may still list it
                        Err(e) if l.service == "archive" && e.status == axum::http::StatusCode::FORBIDDEN => {
                            out.unavailable = Some(e.message);
                        }
                        Err(_) => {}
                        Ok(item) => {
                            out.tracks = album_tracks_from_source(&item, &l.url);
                        }
                    },
                    "artist" => {
                        // The artist's albums and top tracks at once
                        let top_f = async {
                            match l.service {
                                "tidal" => crate::tidal::artist_top_tracks(s, &l.id, 10).await.ok(),
                                "qobuz" => crate::qobuz::artist_top_songs(s, &l.id, 10).await.ok(),
                                "deezer" => crate::deezer::artist_top_tracks(s, &l.id, 10).await.ok(),
                                _ => None,
                            }
                        };
                        let artist_id = format!("artist:{}", l.id);
                        let (art, top) = tokio::join!(svc.artist(s, &artist_id), top_f);
                        match art {
                            Ok(a) => {
                                out.albums = a
                                    .albums
                                    .iter()
                                    .map(|r| ItemAlbum {
                                        id: page_id(&r.hit.url),
                                        title: r.hit.title.clone(),
                                        year: r.hit.year,
                                        image: r.hit.image.clone(),
                                        page: r.hit.url.clone(),
                                        upc: r.hit.upc.clone(),
                                        release: r.release.clone(),
                                    })
                                    .collect();
                                // A service that doesn't say how much it listed isn't taken
                                // for having listed everything
                                out.catalogue = Some(a.catalogue.unwrap_or_else(|| Catalogue {
                                    source: l.service.to_string(),
                                    complete: false,
                                    ..Default::default()
                                }));
                            }
                            // Said, not hidden as "no releases": the page offers to try again
                            Err(e) if out.albums.is_empty() => {
                                out.catalogue = Some(Catalogue {
                                    source: l.service.to_string(),
                                    complete: false,
                                    error: Some(e.message),
                                    ..Default::default()
                                });
                            }
                            Err(_) => {}
                        }
                        out.tracks = top
                            .unwrap_or_default()
                            .into_iter()
                            .map(|h| ItemTrack {
                                no: None,
                                title: h.title,
                                artist: h.creator,
                                duration_ms: h.duration_ms,
                                page: h.uri.as_deref().and_then(page_of_queue_uri).or(Some(h.url)),
                                uri: h.uri,
                                track_id: None,
                                image: h.image,
                                album: h.album,
                                album_id: h.album_url.as_deref().map(page_id),
                                ..Default::default()
                            })
                            .collect();
                    }
                    _ => {}
                }
            }
        }
        if (!out.tracks.is_empty() || !out.albums.is_empty()) && res.link.as_ref() != Some(l) {
            // Say where the list (and Play) actually comes from.
            out.plays_from = Some(plays_from_link(l, access(acc, l.service)));
        }
    }
    // Another source lists it: the restricted one doesn't speak for the page
    if !out.tracks.is_empty() || !out.albums.is_empty() {
        out.unavailable = None;
    }
    // No service lists it: MusicBrainz by the card's MBID (owner's scope decision:
    // Pinakes carries no tracklists or discographies). Rows open their pages;
    // they play once a connected service has them.
    if out.tracks.is_empty() && out.albums.is_empty() {
        if let Some(mbid) = r.and_then(|r| r.mbid()) {
            let (t, a, cat) = musicbrainz_contents(s, &it.kind, &mbid).await;
            out.tracks = t;
            out.albums = a;
            if cat.is_some() {
                out.catalogue = cat;
            }
        }
    }
    if out.kind == "artist" {
        crate::releases::sort_albums(&mut out.albums);
    }
    for t in &mut out.tracks {
        if t.id.is_none() {
            t.id = t.page.as_deref().map(page_id);
        }
    }
    out.total_ms = out.tracks.iter().filter_map(|t| t.duration_ms).sum();
    // Kept, a failed or partial list too (the cache read keeps that one only for
    // ERROR_TTL_SECS): a page polled after its budget gets the answer, not a new crawl; and a
    // restricted answer (10 minutes)
    let failed = out.catalogue.as_ref().is_some_and(|c| c.error.is_some());
    if !out.tracks.is_empty() || !out.albums.is_empty() || failed || out.unavailable.is_some() {
        let lib = s.library.lock().expect("library poisoned");
        let _ = lib.set_setting(
            cache_key,
            &serde_json::to_string(&(pm_library::db::now_unix(), &out)).unwrap_or_default(),
        );
    }
    out
}

/// Queue items for a service link: a track straight from the card, an
/// album through the service's item (its tracks in order).
async fn expand_link(
    s: &NodeState,
    l: &ServiceLink,
    it: &DiscoverItem,
    album: Option<String>,
    duration_secs: Option<u64>,
) -> Result<Vec<pm_zones::QueueItem>, ApiError> {
    use crate::streaming::StreamingService;
    let svc: Box<dyn StreamingService> = match l.service {
        "tidal" => Box::new(crate::tidal::Tidal),
        "qobuz" => Box::new(crate::qobuz::Qobuz),
        "deezer" => Box::new(crate::deezer::Deezer),
        "jamendo" => Box::new(crate::jamendo::Jamendo),
        "archive" => Box::new(crate::archive::InternetArchive),
        "audius" => Box::new(crate::audius::Audius),
        _ => return Ok(Vec::new()),
    };
    // An Audius or Internet Archive song streams directly: the item says the stream
    if l.kind == "track" && matches!(l.service, "audius" | "archive") {
        let item = svc.item(s, &svc_item_id(l)).await?;
        return Ok(item
            .tracks
            .iter()
            .map(|t| crate::archive::queue_item(t, &item))
            .collect());
    }
    if l.kind == "track" {
        let uri = match l.service {
            "tidal" => crate::tidal::track_uri(&l.id),
            "qobuz" => crate::qobuz::track_uri(&l.id),
            "jamendo" => crate::jamendo::track_uri(&l.id),
            _ => crate::deezer::track_uri(&l.id),
        };
        return Ok(vec![pm_zones::QueueItem {
            id: 0,
            uri,
            title: it.title.clone(),
            artist: it.artist.clone(),
            album: album.or_else(|| it.album.clone()),
            album_id: it.album_id.clone(),
            duration_ms: duration_secs.map(|d| d * 1000),
            image: it.image.clone(),
            limit: None,
            by: None,
            reason: None,
        }]);
    }
    if l.kind == "artist" {
        // An artist plays its top songs.
        let top = match l.service {
            "tidal" => crate::tidal::artist_top_tracks(s, &l.id, 20).await?,
            // (without them, below: songs of an album)
            "qobuz" => crate::qobuz::artist_top_songs(s, &l.id, 20)
                .await
                .unwrap_or_default(),
            _ => crate::deezer::artist_top_tracks(s, &l.id, 20).await?,
        };
        if l.service == "qobuz" && top.is_empty() {
            let a = svc.artist(s, &format!("artist:{}", l.id)).await?;
            let Some(first) = pm_sources::releases::to_play(&a.albums, &a.name, 1)
                .into_iter()
                .next()
            else {
                return Ok(Vec::new());
            };
            let al = svc.item(s, &first.hit.id).await?;
            let alb_id = Some(page_id(&al.url));
            return Ok(al
                .tracks
                .iter()
                .take(20)
                .map(|t| pm_zones::QueueItem {
                    id: 0,
                    uri: t.url.clone(),
                    title: Some(t.title.clone()),
                    artist: t.artist.clone().or_else(|| al.creator.clone()),
                    album: Some(al.title.clone()),
                    album_id: alb_id.clone(),
                    duration_ms: t.duration_ms,
                    image: al.image.clone().or_else(|| it.image.clone()),
                    limit: None,
                    by: None,
                    reason: None,
                })
                .collect());
        }
        return Ok(top
            .into_iter()
            .filter_map(|h| {
                Some(pm_zones::QueueItem {
                    id: 0,
                    uri: h.uri?,
                    title: Some(h.title),
                    artist: h.creator,
                    album: h.album,
                    album_id: h.album_url.as_deref().map(page_id),
                    duration_ms: h.duration_ms,
                    image: h.image,
                    limit: None,
                    by: None,
                    reason: None,
                })
            })
            .collect());
    }
    let album = svc.item(s, &svc_item_id(l)).await?;
    let alb_id = Some(page_id(&l.url));
    Ok(album
        .tracks
        .iter()
        .map(|t| pm_zones::QueueItem {
            id: 0,
            uri: t.url.clone(),
            title: Some(t.title.clone()),
            artist: t.artist.clone().or_else(|| album.creator.clone()),
            album: Some(album.title.clone()),
            album_id: alb_id.clone(),
            duration_ms: t.duration_ms,
            image: t
                .image
                .clone()
                .or_else(|| album.image.clone())
                .or_else(|| it.image.clone()),
            limit: None,
            by: None,
            reason: None,
        })
        .collect())
}

fn chart_type(t: Option<&str>) -> &'static str {
    match t {
        Some("albums") => "MusicAlbum",
        Some("artists") => "MusicGroup",
        _ => "MusicRecording",
    }
}

/// `GET /v1/discover/charts?type=tracks|albums&window=24h|7d|30d`: Pinakes's
/// chart, one song across services one row.
pub(crate) async fn charts(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<DiscoverPage> {
    let d = discovery(&s)?;
    let limit = q.limit.unwrap_or(30).min(200);
    let window = q.window.clone().unwrap_or_else(|| "7d".into());
    let p = d
        .trending_of(chart_type(q.type_.as_deref()), &window, limit)
        .await
        .map_err(upstream)?;
    let acc = service_access(&s);
    let lib = s.library.lock().expect("library poisoned");
    Ok(Json(page(&acc, &lib, Vec::new(), &p.items)))
}

/// `GET /v1/discover/search?q=&type=`: Pinakes's text search over music
/// cards (tracks by default), each joined to the library.
pub(crate) async fn search(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<DiscoverPage> {
    let d = discovery(&s)?;
    let term = q.q.clone().unwrap_or_default();
    if term.trim().is_empty() {
        return Err(ApiError::bad_request("q is required"));
    }
    let limit = q.limit.unwrap_or(20).min(100);
    let type_ = match q.type_.as_deref() {
        Some("albums") => Some("MusicAlbum".to_string()),
        Some("artists") => Some("MusicGroup".to_string()),
        Some("tracks") => Some("MusicRecording".to_string()),
        // The cards this page shows (`is_music`), so the limit is not spent on kinds dropped below
        _ => Some(pm_pubky::pinakes::music_card_types()),
    };
    let resp = d
        .pinakes()
        .search(&pm_pubky::pinakes::SearchQuery {
            q: Some(term.trim().to_string()),
            type_,
            limit: Some(limit),
            ..Default::default()
        })
        .await
        .map_err(upstream)?;
    let cards: Vec<pm_pubky::pinakes::Card> = resp.items.into_iter().filter(|c| c.is_music()).collect();
    let items = pm_pubky::discovery::items_from_cards(cards);
    let acc = service_access(&s);
    let lib = s.library.lock().expect("library poisoned");
    Ok(Json(page(&acc, &lib, Vec::new(), &items)))
}

/// `GET /v1/discover/item?uri=`: one card with facts, every link, who tagged
/// it on Pubky, and what the library owns of it.
pub(crate) async fn item_detail(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<DiscoverDetail> {
    let Some(uri) = q.uri.clone().filter(|u| !u.trim().is_empty()) else {
        return Err(ApiError::bad_request("uri is required"));
    };
    let uri = uri.trim().to_string();
    let r = match crate::pinakes_reader::card(&s, &uri).await {
        crate::pinakes_reader::Card::Found(r) => *r,
        // Not in Pinakes yet: the provider's own data for that id, never an
        // error page; the client asks again while `reading` is set.
        other => {
            let reading = matches!(other, crate::pinakes_reader::Card::Reading(_));
            let pending = match other {
                crate::pinakes_reader::Card::Reading(Some(p)) => Some(p),
                _ => None,
            };
            let mut item = match describe_from_provider(&s, &uri).await {
                Some(it) => it,
                None => bare_item(&uri),
            };
            if let Some(p) = &pending {
                item.title = item.title.or_else(|| p.card.name.clone());
                item.image = item.image.or_else(|| p.card.image.clone());
                item.description = item.description.or_else(|| p.card.description.clone());
            }
            return Ok(Json(DiscoverDetail {
                item,
                mbid: None,
                isrcs: Vec::new(),
                upc: None,
                duration_secs: None,
                album: None,
                original_album: None,
                artist_type: None,
                on_pubky: None,
                in_library_album: None,
                artist_info: None,
                reading,
            }));
        }
    };
    let facts = r.facts();
    let (mut item, in_library_album) = detail_item(&s, &r);
    fill_from_key(&s, &mut item, in_library_album).await;
    name_from_service(&s, &mut item).await;
    let on_pubky = on_pubky_for(&s, &r.card.uri).await;
    Ok(Json(DiscoverDetail {
        item,
        mbid: r.mbid(),
        isrcs: r.isrcs(),
        upc: r.upc(),
        duration_secs: facts.duration_secs(),
        album: facts.album.clone(),
        original_album: facts.original_album.clone(),
        artist_type: facts.artist_type.clone(),
        on_pubky,
        in_library_album,
        artist_info: None,
        reading: false,
    }))
}

/// Who tagged a URL on Pubky (Nexus): labels with counts, distinct taggers.
pub(crate) async fn on_pubky_for(s: &NodeState, uri: &str) -> Option<OnPubky> {
    let d = s.discovery()?;
    let view = d.nexus().resource_by_uri(uri).await.ok()?;
    let mut tags: Vec<(String, u64)> = view
        .tags
        .iter()
        .map(|t| (t.label.clone(), t.taggers_count.max(t.taggers.len() as u64)))
        .collect();
    tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Some(OnPubky {
        uri: uri.to_string(),
        indexed: true,
        taggers: view.distinct_taggers() as u64,
        faces: faces_of(&view),
        tags,
    })
}

/// The first few people behind each label of a resource (the faces on its tag chips).
fn faces_of(view: &pm_pubky::nexus::ResourceView) -> std::collections::BTreeMap<String, Vec<String>> {
    view.tags
        .iter()
        .map(|t| (t.label.clone(), t.taggers.iter().take(6).cloned().collect()))
        .collect()
}

/// A row for a link nobody describes yet: its service, never the URL as a name.
fn bare_item(u: &str) -> DiscoverItem {
    DiscoverItem {
        versions: 0,
        uri: u.to_string(),
        title: None,
        artist: None,
        description: None,
        image: None,
        taggers: None,
        in_library: None,
        kind: service_link(u, false)
            .map(|l| l.kind.to_string())
            .unwrap_or_else(|| "other".into()),
        site: site_of(u),
        pinakes_id: None,
        group_size: None,
        group_id: None,
        playable: playable_uri(u),
        also_on: Vec::new(),
        page: Some(u.to_string()),
        plays_from: None,
        connect: Vec::new(),
        ..Default::default()
    }
}

/// Items for Pinakes music cards, each with where it plays from here (smart_network.rs).
pub(crate) fn items_for(s: &NodeState, cards: Vec<pm_pubky::pinakes::Card>) -> Vec<DiscoverItem> {
    let items = pm_pubky::discovery::items_from_cards(cards);
    let acc = service_access(s);
    let lib = s.library.lock().expect("library poisoned");
    items.iter().map(|d| item(&acc, &lib, d)).collect()
}

fn page(
    acc: &ServiceAccess,
    lib: &Library,
    facets: Vec<pm_pubky::pinakes::TagFacet>,
    items: &[DiscoveredItem],
) -> DiscoverPage {
    DiscoverPage {
        facets: facets.into_iter().map(|f| (f.label, f.count)).collect(),
        items: items.iter().map(|d| item(acc, lib, d)).collect(),
    }
}

/// The item of a full card: library matches by MBID, ISRC and UPC, every
/// link of the group, and where it plays from.
fn detail_item(s: &NodeState, r: &pm_pubky::pinakes::ResourceDetail) -> (DiscoverItem, Option<i64>) {
    let facts = r.facts();
    let acc = service_access(s);
    let lib = s.library.lock().expect("library poisoned");
    let music = MusicUri::parse(&r.card.uri).ok();
    let multi_isrc_uri = match music.as_ref() {
        Some(MusicUri::Isrc { isrc }) => {
            let code = isrc.to_string();
            crate::song_identity::is_multi_recording_isrc(&lib, &code)
                || crate::song_identity::sure_recording(&lib, &code)
                    .is_some_and(|sure| !crate::song_identity::resource_matches_recording(r, &sure))
        }
        _ => false,
    };
    let ambiguous = pm_pubky::song_identity::card_is_multi_recording(&r.card) || multi_isrc_uri;
    let in_library = if ambiguous {
        None
    } else {
        music
            .as_ref()
            .and_then(|m| lib.tracks_by_canonical(m).ok())
            .and_then(|v| v.into_iter().next())
    };
    let by_isrc = (!ambiguous)
        .then(|| {
            r.isrcs().iter().find_map(|i| {
                if crate::song_identity::is_multi_recording_isrc(&lib, i) {
                    return None;
                }
                let isrc = pm_model::Isrc::parse(i).ok()?;
                lib.tracks_by_canonical(&MusicUri::Isrc { isrc })
                    .ok()?
                    .into_iter()
                    .next()
            })
        })
        .flatten();
    let by_mbid = (!ambiguous)
        .then(|| {
            facts
                .mbid
                .as_deref()
                .and_then(|m| pm_model::Mbid::parse(m).ok())
                .and_then(|mbid| lib.tracks_by_canonical(&MusicUri::Recording { mbid }).ok())
                .and_then(|v| v.into_iter().next())
        })
        .flatten();
    let in_library = in_library.or(by_mbid).or(by_isrc);
    let album = facts
        .upc
        .as_deref()
        .and_then(|u| pm_model::Upc::parse(u).ok())
        .and_then(|u| lib.album_by_upc(&u).ok().flatten())
        .and_then(|a| a.id)
        .or_else(|| {
            in_library
                .as_ref()
                .and_then(|t| t.album.as_ref().and_then(|a| a.id))
        });
    let kind = kind_of(&r.card);
    let mut item = DiscoverItem {
        versions: 0,
        uri: music.map(|m| m.to_url()).unwrap_or_else(|| r.card.uri.clone()),
        title: card_title(&r.card),
        artist: facts.artist.clone().or_else(|| r.card.artist_hint()),
        description: r.card.description.clone(),
        image: r.card.image.clone(),
        taggers: None,
        in_library,
        kind: kind.clone(),
        site: r.card.site.clone(),
        pinakes_id: Some(r.card.id.clone()),
        group_size: r.card.group.as_ref().map(|g| g.size),
        group_id: r.card.group.as_ref().map(|g| g.id.clone()),
        playable: playable_uri(&r.card.uri),
        also_on: if ambiguous {
            Vec::new()
        } else {
            also_on_rows(r.also_on())
        },
        page: Some(r.card.uri.clone()),
        plays_from: None,
        connect: Vec::new(),
        ..Default::default()
    };
    drop(lib);
    let res = resolve(&acc, &item, album.filter(|_| kind == "album"));
    item.plays_from = res.plays_from;
    item.connect = res.connect;
    (item, album)
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, e.to_string())
}

/// A service page as a queue URI the node can play: TIDAL, Qobuz, Deezer, and Jamendo tracks.
pub(crate) fn playable_uri(url: &str) -> Option<String> {
    let l = service_link(url, false)?;
    if l.kind != "track" {
        return None;
    }
    match l.service {
        "tidal" => Some(crate::tidal::track_uri(&l.id)),
        "qobuz" => Some(crate::qobuz::track_uri(&l.id)),
        "deezer" => Some(crate::deezer::track_uri(&l.id)),
        "jamendo" => Some(crate::jamendo::track_uri(&l.id)),
        _ => None,
    }
}

/// Pinakes's links for an exact key (`mbid:<uuid>`, `isrc:<code>`,
/// `upc:<barcode>`) as "Versions" rows: every tagged page carrying the key
/// on any service, then the `also_on` links of those pages; tagged first,
/// with a queue URI when the node can stream it (TIDAL, Deezer). Pinakes
/// has no card for a MusicBrainz URL itself, so keys are the join. Empty
/// without a contact or when nobody on Pubky tagged the recording. Cached
/// The service links of a MusicBrainz URL's own card (Pinakes treats
/// recording, release, artist and ISRC URLs as hubs since pubky/pinakes#24):
/// an identified file's canonical URL gets its versions directly. Unknown
/// hubs are read on demand (paced); empty while Pinakes reads or when the
/// card has no links yet.
pub(crate) async fn hub_versions(s: &Arc<NodeState>, hub: &str) -> Vec<Version> {
    match crate::pinakes_reader::card(s, hub).await {
        crate::pinakes_reader::Card::Found(r) => {
            if pm_pubky::song_identity::card_is_multi_recording(&r.card) {
                return Vec::new();
            }
            if let Ok(MusicUri::Isrc { isrc }) = MusicUri::parse(hub.trim()) {
                let code = isrc.to_string();
                let lib = s.library.lock().expect("library poisoned");
                if crate::song_identity::is_multi_recording_isrc(&lib, &code)
                    || crate::song_identity::sure_recording(&lib, &code)
                        .is_some_and(|sure| !crate::song_identity::resource_matches_recording(&r, &sure))
                {
                    return Vec::new();
                }
            }
            also_on_rows(r.also_on())
        }
        _ => Vec::new(),
    }
}

/// a day.
pub(crate) async fn also_on_versions(s: &NodeState, key: &str, cache_key: &str) -> Vec<Version> {
    let Some(d) = s.discovery() else {
        return Vec::new();
    };
    let isrc_key = key.split_once(':').and_then(|(kind, code)| {
        (kind == "isrc")
            .then(|| pm_pubky::song_identity::validated_isrc(code))
            .flatten()
    });
    // (without `from`: kept by a version that took probable links for sure ones)
    let kept = crate::tidal::cache_get_ttl(s, cache_key, 24 * 3600);
    if let Some(v) = kept.filter(|v| v.iter().all(|v| v.from.is_some())) {
        let allowed = match &isrc_key {
            Some(code) => {
                let lib = s.library.lock().expect("library poisoned");
                let sure = crate::song_identity::sure_recording(&lib, code);
                crate::song_identity::isrc_pinakes_links_fit(&lib, "pinakes-key", code, sure.as_deref())
            }
            None => true,
        };
        if allowed {
            return v;
        }
    }
    let page = match d
        .pinakes()
        .search(&pm_pubky::pinakes::SearchQuery {
            limit: Some(50),
            ..pm_pubky::pinakes::SearchQuery::key(key)
        })
        .await
    {
        Ok(p) => p,
        Err(e) => {
            tracing::debug!(%key, "key search: {e}");
            return Vec::new();
        }
    };
    let mut out: Vec<Version> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let site_slug = |site: &str| site.to_lowercase().replace(' ', "-");
    for card in &page.items {
        if !card.is_ok() || !seen.insert(card.uri.trim_end_matches('/').to_string()) {
            continue;
        }
        let site = card.site.clone().unwrap_or_else(|| "link".into());
        out.push(Version {
            page: None,
            source: site_slug(&site),
            id: card.id.clone(),
            label: site.clone(),
            url: card.uri.clone(),
            uri: playable_uri(&card.uri),
            from: Some("pinakes".into()),
            ..Default::default()
        });
    }
    for card in &page.items {
        for a in &card.also_on {
            if !seen.insert(a.uri.trim_end_matches('/').to_string()) {
                continue;
            }
            let site = a.site.clone().unwrap_or_else(|| "link".into());
            out.push(Version {
                page: None,
                source: site_slug(&site),
                id: a.id.clone().unwrap_or_default(),
                label: site.clone(),
                url: a.uri.clone(),
                uri: playable_uri(&a.uri),
                from: Some("pinakes".into()),
                ..Default::default()
            });
        }
    }
    let song = match key.split_once(':') {
        Some(("mbid", m)) => Some(format!("https://musicbrainz.org/recording/{m}")),
        Some(("isrc", i)) => Some(format!("https://musicbrainz.org/isrc/{i}")),
        _ => None,
    };
    if let Some(song) = song {
        let accepted = {
            let lib = s.library.lock().expect("library poisoned");
            crate::song_identity::keep_key_cards(&lib, &song, &page.items)
        };
        if !accepted {
            return Vec::new();
        }
    }
    crate::tidal::cache_put(s, cache_key, &out);
    out
}

/// `GET /v1/discover/uri?uri=|track_id=|album_id=|artist_id=`: the Pubky
/// view of one object (tags and taggers from Nexus). 412 without a contact.
pub(crate) async fn on_pubky(
    State(s): State<Arc<NodeState>>,
    Query(r): Query<ItemRef>,
) -> ApiResult<OnPubky> {
    let d = discovery(&s)?;
    let uri = {
        let lib = s.library.lock().expect("library poisoned");
        crate::bookmarks::canonical_for(&lib, &r)?
    };
    let url = uri.to_url();
    match d.nexus().resource_by_uri(&url).await {
        Ok(view) => {
            let mut tags: Vec<(String, u64)> = view
                .tags
                .iter()
                .map(|t| (t.label.clone(), t.taggers_count.max(t.taggers.len() as u64)))
                .collect();
            tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            Ok(Json(OnPubky {
                uri: url,
                indexed: true,
                taggers: view.distinct_taggers() as u64,
                faces: faces_of(&view),
                tags,
            }))
        }
        Err(pm_pubky::nexus::NexusError::NotFound) => Ok(Json(OnPubky {
            uri: url,
            indexed: false,
            tags: Vec::new(),
            taggers: 0,
            faces: Default::default(),
        })),
        Err(e) => Err(upstream(e)),
    }
}

/// Trending music in a window (`1h`..`90d`); falls back to all-time
/// activity with tag facets when the upstream does not support windows yet.
pub(crate) async fn trends(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<DiscoverPage> {
    let d = discovery(&s)?;
    let limit = q.limit.unwrap_or(30).min(200);
    let window = q.window.clone().unwrap_or_else(|| "7d".into());
    let (facets, items) = match d.trending(&window, limit).await {
        Ok(p) => (Vec::new(), p.items),
        Err(_) => d.trends(limit).await.map_err(upstream)?,
    };
    let acc = service_access(&s);
    let lib = s.library.lock().expect("library poisoned");
    Ok(Json(page(&acc, &lib, facets, &items)))
}

fn collect_ids_for_uri(lib: &Library, raw: &str, ids: &mut std::collections::HashSet<i64>) {
    if let Ok(u) = MusicUri::parse(raw) {
        if let Ok(ts) = lib.tracks_by_canonical(&u) {
            ids.extend(ts.into_iter().filter_map(|t| t.id.map(|i| i.0)));
        }
        match u {
            MusicUri::Recording { mbid } => {
                if let Ok(ts) = lib.tracks_by_mbid(mbid) {
                    ids.extend(ts.into_iter().filter_map(|t| t.id.map(|i| i.0)));
                }
            }
            MusicUri::Isrc { isrc } => {
                if let Ok(ts) = lib.tracks_by_isrc(isrc.as_str()) {
                    ids.extend(ts.into_iter().filter_map(|t| t.id.map(|i| i.0)));
                }
            }
            _ => {}
        }
    }
}

/// Collect local library track IDs corresponding to `items` (via `in_library`, URI, `also_on`,
/// MBID, or ISRC) so suggested fallback rows never duplicate a song already returned above.
pub(crate) fn existing_track_ids_for_items(
    lib: &Library,
    items: &[DiscoverItem],
) -> std::collections::HashSet<i64> {
    let mut ids = std::collections::HashSet::new();
    for it in items {
        if let Some(tid) = it.in_library.as_ref().and_then(|t| t.id).map(|i| i.0) {
            ids.insert(tid);
        }
        collect_ids_for_uri(lib, &it.uri, &mut ids);
        if let Some(p) = &it.page {
            collect_ids_for_uri(lib, p, &mut ids);
        }
        for v in &it.also_on {
            collect_ids_for_uri(lib, &v.url, &mut ids);
        }
    }
    ids
}

/// A library song as a Discover row that plays from the library.
pub(crate) fn library_song_item(tid: i64, t: pm_model::Track) -> DiscoverItem {
    let uri = t
        .publishable_uri()
        .map(|u| u.to_url())
        .unwrap_or_else(|| format!("track:{tid}"));
    let artist = (!t.artists.is_empty()).then(|| {
        t.artists
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    });
    let image = t
        .album
        .as_ref()
        .and_then(|a| a.id)
        .map(|aid| format!("/v1/library/albums/{aid}/cover"));
    DiscoverItem {
        uri,
        title: Some(t.title.clone()),
        artist,
        image,
        in_library: Some(t),
        kind: "track".into(),
        site: Some("Your library".into()),
        plays_from: Some(PlaysFrom {
            service: "library".into(),
            kind: "track".into(),
            id: tid.to_string(),
            label: "Your library".into(),
            url: None,
            mode: "full".into(),
        }),
        ..Default::default()
    }
}

/// Local library songs carrying all `labels` as Pinakes suggested tags (excluding tracks already
/// returned as human-tagged items).
pub(crate) fn suggested_discover_items(
    s: &NodeState,
    labels: &[String],
    limit: usize,
    existing_track_ids: &std::collections::HashSet<i64>,
) -> Vec<DiscoverItem> {
    if labels.is_empty() || limit == 0 {
        return Vec::new();
    }
    let lib = s.library.lock().expect("library poisoned");
    if !crate::suggested_tags::enabled(&lib) {
        return Vec::new();
    }
    let shown = labels
        .iter()
        .map(|l| format!("#{}", l.trim().trim_start_matches('#').to_lowercase()))
        .collect::<Vec<_>>()
        .join(" ");
    let Ok(hits) = lib.search_tracks_by_suggested_tags(labels, true, limit + existing_track_ids.len()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (tid, _) in hits {
        if existing_track_ids.contains(&tid) {
            continue;
        }
        let Ok(Some(t)) = lib.get_track(pm_model::TrackId(tid)) else {
            continue;
        };
        out.push(DiscoverItem {
            suggested: Some(shown.clone()),
            ..library_song_item(tid, t)
        });
        if out.len() >= limit {
            break;
        }
    }
    out
}

/// Append local library songs carrying all `labels` as Pinakes suggested tags inside
/// `spawn_blocking` (deduplicating against tracks already in `items`).
pub(crate) async fn append_suggested_discover_items(
    s: &Arc<NodeState>,
    items: Vec<DiscoverItem>,
    labels: Vec<String>,
    limit: usize,
) -> Vec<DiscoverItem> {
    let rem = limit.saturating_sub(items.len());
    if rem == 0 || labels.is_empty() {
        return items;
    }
    let st = s.clone();
    let existing = items;
    tokio::task::spawn_blocking(move || {
        let mut items = existing;
        let known = {
            let lib = st.library.lock().expect("library poisoned");
            existing_track_ids_for_items(&lib, &items)
        };
        items.extend(suggested_discover_items(&st, &labels, rem, &known));
        items
    })
    .await
    .unwrap_or_default()
}

pub(crate) async fn by_tag(
    State(s): State<Arc<NodeState>>,
    Path(label): Path<String>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<DiscoverPage> {
    let limit = q.limit.unwrap_or(30).min(200);
    let suggested_on = {
        let lib_lock = s.library.clone();
        tokio::task::spawn_blocking(move || {
            let lib = lib_lock.lock().expect("library poisoned");
            crate::suggested_tags::enabled(&lib)
        })
        .await
        .unwrap_or(false)
    };
    let allow_suggested = q.suggested != Some(false) && suggested_on;
    let mut out = match discovery(&s) {
        Ok(d) => match d.by_tag(&label, limit, q.cursor.clone()).await {
            Ok(p) => {
                let st = s.clone();
                let acc = service_access(&s);
                tokio::task::spawn_blocking(move || {
                    let lib = st.library.lock().expect("library poisoned");
                    page(&acc, &lib, Vec::new(), &p.items)
                })
                .await
                .unwrap_or_else(|_| DiscoverPage {
                    facets: Vec::new(),
                    items: Vec::new(),
                })
            }
            Err(e) if !allow_suggested => return Err(upstream(e)),
            Err(_) => DiscoverPage {
                facets: Vec::new(),
                items: Vec::new(),
            },
        },
        Err(e) if !allow_suggested => return Err(e),
        Err(_) => DiscoverPage {
            facets: Vec::new(),
            items: Vec::new(),
        },
    };
    if allow_suggested && q.cursor.is_none() {
        out.items = append_suggested_discover_items(&s, out.items, vec![label], limit).await;
    }
    Ok(Json(out))
}

pub(crate) async fn friends(
    State(s): State<Arc<NodeState>>,
    Path(viewer): Path<String>,
    Query(q): Query<DiscoverQuery>,
) -> ApiResult<DiscoverPage> {
    let d = discovery(&s)?;
    let p = d
        .friends_activity(&viewer, q.limit.unwrap_or(30).min(200), q.cursor.clone())
        .await
        .map_err(upstream)?;
    let acc = service_access(&s);
    let lib = s.library.lock().expect("library poisoned");
    Ok(Json(page(&acc, &lib, Vec::new(), &p.items)))
}

#[cfg(test)]
mod archive_links {
    use super::*;

    #[test]
    fn an_archive_item_is_a_service_link_the_node_can_stream() {
        let l = service_link(
            "https://archive.org/details/gd1977-05-08.sbd.hicks.4982.sbeok.shnf",
            false,
        )
        .unwrap();
        assert_eq!(
            (l.service, l.kind, l.id.as_str()),
            ("archive", "album", "gd1977-05-08.sbd.hicks.4982.sbeok.shnf")
        );
        assert_eq!(
            svc_item_id(&l),
            "gd1977-05-08.sbd.hicks.4982.sbeok.shnf",
            "the archive's item takes the bare identifier"
        );
        assert!(service_link("https://archive.org/details/", false).is_none());
        assert!(service_link("https://archive.org/search?query=x", false).is_none());
        assert!(
            service_link("https://archive.org/details/a%20b", false).is_none(),
            "an escaped identifier is not one"
        );
        let tidal = service_link("https://tidal.com/album/1", false).unwrap();
        assert_eq!(svc_item_id(&tidal), "album:1");
    }

    #[test]
    fn another_cards_archive_set_or_audius_song_never_plays_for_this_item() {
        let acc = ServiceAccess {
            archive: Access::Full,
            audius: Access::Full,
            jamendo: Access::No,
            tidal: Access::No,
            qobuz: Access::No,
            spotify: Access::No,
            deezer: Access::Preview,
            off: 0,
        };
        let row = |url: &str| Version {
            source: String::new(),
            id: String::new(),
            label: String::new(),
            url: url.into(),
            uri: None,
            page: None,
            ..Default::default()
        };
        let others = vec![
            row("https://archive.org/details/some-live-set"),
            row("https://audius.co/someone/a-song"),
            row("https://www.deezer.com/track/3"),
        ];
        // A song's card: the archive's set (an album) is not this song; an Audius song may be
        let song = DiscoverItem {
            kind: "track".into(),
            also_on: others,
            ..Default::default()
        };
        let r = resolve(&acc, &song, None);
        assert_eq!(
            r.link.as_ref().map(|l| l.service),
            Some("audius"),
            "a song may play a song"
        );
        assert!(
            r.link.as_ref().is_none_or(|l| l.service != "archive"),
            "a whole archive set never plays for one song"
        );
        // An album's card: the archive's set may, the Audius song may not (listed first, it
        // would win the tie)
        let album = DiscoverItem {
            kind: "album".into(),
            also_on: vec![
                row("https://audius.co/someone/a-song"),
                row("https://archive.org/details/some-live-set"),
            ],
            ..Default::default()
        };
        let r = resolve(&acc, &album, None);
        assert_eq!(r.link.as_ref().map(|l| l.service), Some("archive"));
        // A card of another kind: neither, so nothing plays from them
        let artist = DiscoverItem {
            kind: "artist".into(),
            also_on: vec![row("https://archive.org/details/x"), row("https://audius.co/a/b")],
            ..Default::default()
        };
        let r = resolve(&acc, &artist, None);
        assert!(r.link.is_none() && r.plays_from.is_none(), "{:?}", r.link);
    }

    #[test]
    fn an_audius_song_link_resolves_through_its_permalink() {
        let l = service_link("https://audius.co/techwipe/ambient-piano-interlude-353852", false).unwrap();
        assert_eq!(
            (l.service, l.kind, l.id.as_str()),
            ("audius", "track", "techwipe/ambient-piano-interlude-353852")
        );
        assert_eq!(
            svc_item_id(&l),
            "permalink:techwipe/ambient-piano-interlude-353852"
        );
        assert!(
            service_link("https://audius.co/techwipe", false).is_none(),
            "a user's page"
        );
        assert!(
            service_link("https://audius.co/techwipe/album/chill", false).is_none(),
            "an album, not a song"
        );
        assert!(service_link("https://audius.co/a%20b/c", false).is_none());
        for u in [
            "https://audius.co/trending/underground",
            "https://audius.co/explore/remixables",
            "https://audius.co/techwipe/tracks",
            "https://audius.co/techwipe/reposts",
        ] {
            assert!(
                service_link(u, false).is_none(),
                "{u} is a page of the site, not a song"
            );
        }
    }
}
