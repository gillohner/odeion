//! Home in phone mode (`GET /v1/home/{section}`): Pinakes' music rows, asked by the phone itself
//! (music `type=`s only, as the node asks them): trending songs, albums and artists, and what is
//! new on Pubky. A card shows only when it has a link on a service this phone plays (TIDAL or
//! Qobuz, signed in here), and its song plays from there; the rest of Pubky stays on the node.
//! Each section is kept a few minutes, as on the node. The answer has the node's shape
//! (`HomeSection`: `{section, items, note?, error?}`).

use super::{data, err, ActiveSources, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::pinakes::{Card, PinakesClient, SearchQuery};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The rows the phone has.
pub const SECTIONS: [&str; 11] = [
    "trending-songs",
    "trending-albums",
    "trending-artists",
    "new",
    "tag",
    "tags",
    "new-collections",
    "following",
    "similar-people",
    "podcasts",
    "yours",
];

#[derive(Debug, Deserialize, Default)]
pub(crate) struct LibraryHomeQuery {
    limit: Option<usize>,
}

/// `GET /v1/library/home`: private local play history (`play-history.json`, never synced),
/// phone-added songs/albums, and forgotten bookmarks on this phone.
pub(crate) async fn library_home(State(p): State<Arc<Phone>>, Query(q): Query<LibraryHomeQuery>) -> Response {
    let limit = q.limit.unwrap_or(12).clamp(1, 50);
    let history = data::load_play_history(&p).unwrap_or_default();
    let played_albums: Vec<Value> = history
        .iter()
        .filter_map(|e| {
            e.album_id.map(|aid| {
                json!({
                    "id": aid,
                    "title": e.album.as_deref().unwrap_or(&e.title),
                    "album_artist": e.artist,
                    "year": Value::Null,
                })
            })
        })
        .take(limit)
        .collect();
    let recently_played_items: Vec<Value> = history
        .iter()
        .take(limit)
        .map(|e| {
            if e.kind == "album" {
                json!({
                    "kind": "album",
                    "id": e.album_id.map(|id| format!("lib-{id}")),
                    "album_id": e.album_id,
                    "title": e.title,
                    "artist": e.artist,
                    "image": e.image,
                })
            } else {
                json!({
                    "kind": "track",
                    "id": e.track_id.map(|id| format!("lib-{id}")),
                    "track_id": e.track_id,
                    "uri": e.uri,
                    "page": e.uri.as_deref().and_then(super::item::song_page),
                    "playable": e.uri,
                    "title": e.title,
                    "artist": e.artist,
                    "album": e.album,
                    "image": e.image,
                    "duration_ms": e.duration_ms,
                })
            }
        })
        .collect();

    let songs = p.songs.list();
    let mut seen_albums: HashSet<i64> = HashSet::new();
    let mut recently_added: Vec<Value> = Vec::new();
    let mut added_items: Vec<Value> = Vec::new();
    for s in songs.iter().rev() {
        if added_items.len() >= limit {
            break;
        }
        if let (Some(aid), Some(al)) = (s.album_id(), s.album.as_ref()) {
            if seen_albums.insert(aid) {
                let by = s
                    .album_artist
                    .clone()
                    .or_else(|| (!s.artists.is_empty()).then(|| s.artists.join(", ")));
                let img = s
                    .cover
                    .as_ref()
                    .map(|_| format!("/v1/library/albums/{aid}/cover"));
                recently_added.push(json!({
                    "id": aid,
                    "title": al,
                    "album_artist": by,
                    "year": s.year,
                }));
                added_items.push(json!({
                    "kind": "album",
                    "id": format!("lib-{aid}"),
                    "album_id": aid,
                    "title": al,
                    "artist": by,
                    "year": s.year,
                    "image": img,
                }));
            }
        } else {
            added_items.push(json!({
                "kind": "track",
                "id": format!("lib-{}", s.id),
                "track_id": s.id,
                "uri": s.canonical,
                "title": s.title,
                "artist": (!s.artists.is_empty()).then(|| s.artists.join(", ")),
                "duration_ms": s.duration_ms,
            }));
        }
    }

    let cutoff = pm_pubky::ids::now_micros() / 1_000_000 - 60 * 24 * 3600;
    let last_by_track: HashMap<i64, i64> = history
        .iter()
        .filter_map(|e| e.track_id.map(|id| (id, e.played_at)))
        .collect();
    let local_bms = data::load(&p).map(|l| l.bookmarks).unwrap_or_default();
    let forgotten: Vec<Value> = songs
        .iter()
        .filter(|s| {
            s.canonical.as_deref().is_some_and(|u| local_bms.contains_key(u))
                && last_by_track.get(&s.id).copied().unwrap_or(0) < cutoff
        })
        .take(limit)
        .map(super::songs::Song::track)
        .collect();

    Json(json!({
        "recently_played": played_albums,
        "recently_played_items": recently_played_items,
        "recently_added": recently_added,
        "added_items": added_items,
        "forgotten": forgotten,
    }))
    .into_response()
}

/// How long a row is kept.
const TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Deserialize, Default)]
pub(crate) struct HomeQuery {
    window: Option<String>,
    limit: Option<usize>,
    labels: Option<String>,
}

fn client(p: &Phone) -> Option<PinakesClient> {
    let (_, base) = p.pinakes_snapshot();
    if base != pm_pubky::config::DEFAULT_PINAKES_BASE {
        return super::suggested::pinakes_client_for_base(&base);
    }
    super::data::discovery()
        .map(|d| d.pinakes().clone())
        .or_else(|| super::suggested::pinakes_client_for_base(&base))
}
type Kept = Mutex<HashMap<String, (Instant, Value)>>;

fn kept() -> &'static Kept {
    static K: OnceLock<Kept> = OnceLock::new();
    K.get_or_init(Default::default)
}

pub(crate) fn clear_cache() {
    kept().lock().expect("home kept").clear();
}

/// The link of a card, of the card's own kind (an album card never plays one song), on a service
/// this phone plays: the earliest enabled service in `order` across the card's own URI and its
/// "also on" links. `(service, id, page URL)`.
fn service_link(
    c: &Card,
    kind: &str,
    order: &[String],
    active: ActiveSources,
) -> Option<(&'static str, String, String)> {
    std::iter::once(c.uri.as_str())
        .chain(c.also_on.iter().map(|a| a.uri.as_str()))
        .filter_map(|u| {
            let (svc, skind, id) = super::item::service_item_of_url(u)?;
            (active.has(svc) && skind == kind).then(|| (svc, id, u.to_string()))
        })
        .min_by_key(|(svc, _, _)| order.iter().position(|o| o == svc).unwrap_or(usize::MAX))
}

fn kind_of(c: &Card) -> Option<&'static str> {
    match c.type_.as_deref()? {
        "MusicRecording" => Some("track"),
        "MusicAlbum" | "MusicRelease" => Some("album"),
        "MusicGroup" => Some("artist"),
        _ => None,
    }
}

fn card_sources(
    p: &Phone,
    c: &Card,
    kind: &str,
    order: &[String],
    active: ActiveSources,
) -> (Vec<pm_model::SourceMeta>, Option<super::songs::Song>) {
    let img = c
        .image
        .as_deref()
        .filter(|u| u.starts_with("https://"))
        .map(str::to_string);
    let cached = p.isrc_cache.entry(&c.uri);
    let album = c
        .album
        .clone()
        .or_else(|| cached.as_ref().and_then(|e| e.meta.album.clone()));
    let album_id = cached.as_ref().and_then(|e| e.meta.album_id.clone());
    let title = c
        .name
        .clone()
        .or_else(|| cached.as_ref().and_then(|e| e.meta.title.clone()));
    let artist = c
        .artist_hint()
        .or_else(|| cached.as_ref().and_then(|e| e.meta.artist.clone()));

    let mut local_match: Option<super::songs::Song> = None;
    let l = super::data::load(p).ok();
    let card_keys = super::song_ids::keys_for_uri(p, l.as_ref(), &c.uri, Some(c)).to_strings();
    for s in p.songs.list() {
        let sk = super::song_ids::keys_for_song(p, &s).to_strings();
        if sk.iter().any(|k| card_keys.contains(k)) {
            local_match = Some(s);
            break;
        }
    }

    let mut sources: Vec<pm_model::SourceMeta> = Vec::new();
    if let Some(s) = &local_match {
        sources.push(pm_model::SourceMeta {
            service: "library".into(),
            name: "This phone".into(),
            url: None,
            label: "This phone".into(),
            mode: "full".into(),
            available: true,
            stream_uri: Some(format!("track:{}", s.id)),
            track_id: Some(s.id),
            title: Some(s.title.clone()),
            artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
            album: s.album.clone(),
            album_id: s.album_id().map(|a| format!("lib-{a}")),
            image: s
                .cover
                .is_some()
                .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                .flatten(),
            duration_ms: s.duration_ms.filter(|&d| d > 0),
            year: s.year,
        });
    }
    for u in std::iter::once(c.uri.as_str()).chain(c.also_on.iter().map(|a| a.uri.as_str())) {
        let Some((svc, skind, id)) = super::item::service_item_of_url(u) else {
            continue;
        };
        if skind != kind {
            continue;
        }
        let on = active.has(svc);
        let svc_name = super::item::label(svc);
        let u_cached = p.isrc_cache.entry(u);
        let is_own = norm_uri(u) == norm_uri(&c.uri);
        sources.push(pm_model::SourceMeta {
            service: svc.into(),
            name: svc_name.into(),
            url: Some(u.to_string()),
            label: if on {
                svc_name.into()
            } else {
                format!("{svc_name} · not connected")
            },
            mode: if on { "full" } else { "none" }.into(),
            available: on,
            stream_uri: on.then(|| super::item::playable_uri(svc, skind, &id)).flatten(),
            track_id: None,
            title: if is_own {
                title.clone()
            } else {
                u_cached
                    .as_ref()
                    .and_then(|e| e.meta.title.clone())
                    .or_else(|| title.clone())
            },
            artist: if is_own {
                artist.clone()
            } else {
                u_cached
                    .as_ref()
                    .and_then(|e| e.meta.artist.clone())
                    .or_else(|| artist.clone())
            },
            album: if is_own {
                album.clone()
            } else {
                u_cached.as_ref().and_then(|e| e.meta.album.clone())
            },
            album_id: if is_own {
                album_id.clone()
            } else {
                u_cached.as_ref().and_then(|e| e.meta.album_id.clone())
            },
            image: if is_own {
                img.clone()
            } else {
                u_cached
                    .as_ref()
                    .and_then(|e| e.meta.image.clone())
                    .or_else(|| img.clone())
            },
            duration_ms: u_cached.as_ref().and_then(|e| e.meta.duration_ms),
            year: None,
        });
    }
    let mut full_order = vec!["library".to_string()];
    for o in order {
        if !full_order.contains(o) {
            full_order.push(o.clone());
        }
    }
    let pos = |svc: &str| full_order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
    sources.sort_by_key(|s| (!s.available, pos(&s.service)));
    (sources, local_match)
}

/// Merge tag page cards strictly by exact non-chaining identity (`mb:` / `isrc:` / exact URL),
/// never by title and artist, and pick presentation fields from the winning source in `order`.
fn merge_tag_cards(
    p: &Arc<Phone>,
    l: &data::Local,
    cards: &[Card],
    order: &[String],
    active: ActiveSources,
    limit: usize,
) -> (Vec<Value>, bool) {
    #[derive(Clone)]
    struct GroupRow {
        kind: &'static str,
        uri: String,
        title: Option<String>,
        artist: Option<String>,
        album: Option<String>,
        album_id: Option<String>,
        description: Option<String>,
        image: Option<String>,
        site: Option<String>,
        pinakes_id: String,
        entry_uris: Vec<String>,
        sources: Vec<pm_model::SourceMeta>,
        also_on: Vec<Value>,
        local: Option<super::songs::Song>,
    }

    let mut grouper: pm_pubky::song_identity::IdentityGrouper<GroupRow> =
        pm_pubky::song_identity::IdentityGrouper::new();
    let mut sched_uris: Vec<String> = Vec::new();
    for c in cards {
        if !c.is_ok() {
            continue;
        }
        let Some(kind) = kind_of(c) else {
            continue;
        };
        let img = c
            .image
            .as_deref()
            .filter(|u| u.starts_with("https://"))
            .map(str::to_string);
        p.isrc_cache.save_card(
            &c.uri,
            c,
            Some(&super::song_ids::CachedLinkMeta {
                title: c.name.clone(),
                artist: c.artist_hint(),
                album: c.album.clone(),
                album_id: None,
                image: img.clone(),
                duration_ms: pm_pubky::song_identity::card_duration_ms(c),
            }),
        );
        if c.uri.starts_with("http") && !sched_uris.contains(&c.uri) {
            sched_uris.push(c.uri.clone());
        }
        let (sources, local) = card_sources(p, c, kind, order, active);
        if sources.iter().all(|s| !s.available) {
            continue;
        }
        let keys = super::song_ids::keys_for_uri(p, Some(l), &c.uri, Some(c));
        let also_on: Vec<Value> = c
            .also_on
            .iter()
            .map(|a| json!({ "uri": a.uri, "site": a.site, "label": a.site.clone().unwrap_or_else(|| "Link".into()) }))
            .collect();
        let row = GroupRow {
            kind,
            uri: c.uri.clone(),
            title: c.name.clone(),
            artist: c.artist_hint(),
            album: c.album.clone(),
            album_id: None,
            description: c.description.clone(),
            image: img,
            site: c.site.clone(),
            pinakes_id: c.id.clone(),
            entry_uris: vec![c.uri.clone()],
            sources,
            also_on,
            local,
        };
        grouper.insert_with(&keys, row, |kept, inc| {
            if kept.local.is_none() {
                kept.local = inc.local;
            }
            if kept.title.is_none() {
                kept.title = inc.title;
            }
            if kept.artist.is_none() {
                kept.artist = inc.artist;
            }
            if kept.album.is_none() {
                kept.album = inc.album;
            }
            if kept.image.is_none() {
                kept.image = inc.image;
            }
            for u in inc.entry_uris {
                if !kept.entry_uris.contains(&u) {
                    kept.entry_uris.push(u);
                }
            }
            for s in inc.sources {
                if !kept
                    .sources
                    .iter()
                    .any(|x| x.service == s.service && x.url == s.url && x.track_id == s.track_id)
                {
                    kept.sources.push(s);
                }
            }
            for v in inc.also_on {
                if !kept.also_on.iter().any(|x| x["uri"] == v["uri"]) {
                    kept.also_on.push(v);
                }
            }
        });
    }

    let mut identity_pending = super::song_ids::schedule_links(p, sched_uris, true);
    if super::song_ids::schedule_song_probes(p, p.songs.list()) {
        identity_pending = true;
    }
    let mut full_order = vec!["library".to_string()];
    for o in order {
        if !full_order.contains(o) {
            full_order.push(o.clone());
        }
    }
    let pos = |svc: &str| full_order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
    let mut out = Vec::new();
    for mut g in grouper.finish() {
        g.sources.sort_by_key(|s| (!s.available, pos(&s.service)));
        let win = pm_model::pick_winner(&g.sources, &full_order).map(|i| g.sources[i].clone());
        let plays_from = win.as_ref().map(|w| {
            let sid = w
                .url
                .as_deref()
                .and_then(super::item::service_item_of_url)
                .map(|(_, k, id)| format!("{k}:{id}"))
                .or_else(|| w.track_id.map(|id| format!("track:{id}")))
                .unwrap_or_default();
            json!({
                "service": w.service,
                "kind": g.kind,
                "id": sid,
                "label": w.label,
                "url": w.url,
                "mode": w.mode,
            })
        });
        let win_url = win
            .as_ref()
            .and_then(|w| w.url.clone())
            .unwrap_or_else(|| g.uri.clone());
        let playable = win
            .as_ref()
            .filter(|w| w.service != "library")
            .and_then(|w| w.stream_uri.clone());
        let mut tags: Vec<String> = Vec::new();
        for t in l.tags.values() {
            if g.entry_uris.iter().any(|eu| norm_uri(eu) == norm_uri(&t.uri)) {
                let lbl = pm_pubky::smart_rules::norm_tag(&t.label);
                if !tags.contains(&lbl) {
                    tags.push(lbl);
                }
            }
        }
        tags.sort();
        out.push(json!({
            "uri": win_url,
            "page": win_url,
            "title": win.as_ref().and_then(|w| w.title.clone()).or(g.title),
            "artist": win.as_ref().and_then(|w| w.artist.clone()).or(g.artist),
            "album": win.as_ref().and_then(|w| w.album.clone()).or(g.album),
            "album_id": win.as_ref().and_then(|w| w.album_id.clone()).or(g.album_id),
            "description": g.description,
            "image": win.as_ref().and_then(|w| w.image.clone()).or(g.image),
            "kind": g.kind,
            "site": win.as_ref().map(|w| w.name.clone()).or(g.site),
            "pinakes_id": g.pinakes_id,
            "playable": playable,
            "plays_from": plays_from,
            "sources": g.sources,
            "entry_uris": g.entry_uris,
            "also_on": g.also_on,
            "tags": tags,
        }));
        if out.len() >= limit {
            break;
        }
    }
    (out, identity_pending)
}

/// A card as a Home item (the node's `DiscoverItem` fields the page reads).
pub(crate) fn item_of(c: &Card, order: &[String], active: ActiveSources) -> Option<Value> {
    let kind = kind_of(c)?;
    let (svc, id, page) = service_link(c, kind, order, active)?;
    let image = c.image.as_deref().filter(|u| u.starts_with("https://"));
    Some(json!({
        "uri": page,
        "page": page,
        "title": c.name,
        "artist": c.artist_hint(),
        "description": c.description,
        "image": image,
        "kind": kind,
        "site": c.site,
        "pinakes_id": c.id,
        "playable": super::item::playable_uri(svc, kind, &id),
        "also_on": [],
    }))
}

fn norm_uri(u: &str) -> String {
    let lo = u.trim().to_ascii_lowercase();
    pm_model::MusicUri::parse(u)
        .map(|m| m.to_url().to_ascii_lowercase())
        .unwrap_or(lo)
}

fn known_track_keys(p: &Phone) -> (HashSet<String>, HashSet<(String, String)>) {
    let mut uris = HashSet::new();
    let mut pairs = HashSet::new();
    for s in p.songs.list() {
        if let Some(c) = &s.canonical {
            uris.insert(norm_uri(c));
        }
        let artist = s
            .artists
            .first()
            .map(|a| a.to_ascii_lowercase())
            .unwrap_or_default();
        pairs.insert((s.title.trim().to_ascii_lowercase(), artist));
    }
    if let Ok(l) = data::load(p) {
        for u in l.bookmarks.keys() {
            uris.insert(norm_uri(u));
        }
    }
    (uris, pairs)
}

fn is_known_song(c: &Card, uris: &HashSet<String>, pairs: &HashSet<(String, String)>) -> bool {
    if uris.contains(&norm_uri(&c.uri)) || c.also_on.iter().any(|a| uris.contains(&norm_uri(&a.uri))) {
        return true;
    }
    if let Some(name) = c.name.as_deref() {
        let t = name.trim().to_ascii_lowercase();
        let a = c
            .artist_hint()
            .map(|x| x.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if !t.is_empty() && (pairs.contains(&(t.clone(), a)) || pairs.contains(&(t, String::new()))) {
            return true;
        }
    }
    false
}

fn card_matches_phone_song(c: &Card, uris: &HashSet<String>) -> Option<Value> {
    let matched =
        uris.contains(&norm_uri(&c.uri)) || c.also_on.iter().any(|a| uris.contains(&norm_uri(&a.uri)));
    if !matched {
        return None;
    }
    let kind = kind_of(c)?;
    let image = c.image.as_deref().filter(|u| u.starts_with("https://"));
    Some(json!({
        "uri": c.uri,
        "page": c.uri,
        "title": c.name,
        "artist": c.artist_hint(),
        "description": c.description,
        "image": image,
        "kind": kind,
        "site": c.site,
        "pinakes_id": c.id,
        "also_on": [],
    }))
}

const COLLECTION_PAGES: u32 = 6;

async fn music_collections(
    d: &pm_pubky::Discovery,
    skip_author: Option<&str>,
    want: usize,
) -> Result<(Vec<Value>, Option<String>), String> {
    let mut collections = Vec::new();
    let mut seen = HashSet::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    for page in 0..COLLECTION_PAGES {
        let ask = d.nexus().collections(None, page * pm_pubky::nexus::STREAM_PAGE);
        let posts = match tokio::time::timeout_at(deadline, ask).await {
            Ok(Ok(posts)) => posts,
            failed => {
                let error = match failed {
                    Ok(Err(e)) => pm_pubky::discovery::clean_nexus_error("phone new collections", &e),
                    _ => "Pubky did not answer in time.".to_string(),
                };
                return if collections.is_empty() {
                    Err(error)
                } else {
                    Ok((collections, Some(error)))
                };
            }
        };
        if posts.is_empty() {
            break;
        }
        for post in posts {
            let details = post.details;
            if !pm_pubky::v1::holds_music(&details.content) {
                continue;
            }
            let Some((user, id)) = pm_pubky::schemas::post_key_and_id(&details.uri) else {
                continue;
            };
            if skip_author == Some(user.as_str()) || !seen.insert((user.clone(), id.clone())) {
                continue;
            }
            let Ok(content) = serde_json::from_str::<Value>(&details.content) else {
                continue;
            };
            let name = content["name"]
                .as_str()
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| id.clone());
            let description = content["description"]
                .as_str()
                .map(str::trim)
                .filter(|d| !d.is_empty());
            let updated_at = pm_pubky::v1::micros_of(&id).unwrap_or(0);
            collections.push(json!({
                "user": user,
                "id": id,
                "link": details.uri,
                "name": name,
                "description": description,
                "items": content["items"].as_array().map_or(0, Vec::len),
                "covers": [],
                "updated_at": updated_at,
            }));
            if collections.len() >= want {
                break;
            }
        }
        if collections.len() >= want {
            break;
        }
    }
    Ok((collections, None))
}

pub(crate) async fn explore_section(
    State(p): State<Arc<Phone>>,
    Path(name): Path<String>,
    Query(q): Query<HomeQuery>,
) -> Response {
    section(State(p), Path(name), Query(q)).await
}

pub(crate) async fn section(
    State(p): State<Arc<Phone>>,
    Path(name): Path<String>,
    Query(q): Query<HomeQuery>,
) -> Response {
    if !SECTIONS.contains(&name.as_str()) {
        return err(StatusCode::NOT_FOUND, "no such Home row on this phone");
    }
    let active = p.active_sources();
    let order = super::stored_play_order(p.store.as_ref());
    let default_limit = if name == "tags" { 24 } else { 12 };
    let limit = q.limit.unwrap_or(default_limit).clamp(1, 60);
    let window = q
        .window
        .filter(|w| ["24h", "7d", "30d"].contains(&w.as_str()))
        .unwrap_or_else(|| "7d".into());
    let disc = data::discovery();
    let (_, mem_base) = p.pinakes_snapshot();
    if name == "similar-people" {
        return Json(json!({ "section": "similar-people", "people": [] })).into_response();
    }
    if name == "podcasts" {
        if !p.source_enabled("podcasts") {
            return Json(json!({
                "section": "podcasts",
                "items": [],
                "note": "Podcasts is turned off in Settings › Music services."
            }))
            .into_response();
        }
        let feeds = super::radio_podcasts::feeds(&p);
        if !feeds.is_empty() {
            let prog = super::radio_podcasts::progress_map(&p);
            let eps = pm_sources::podcasts::newest_episodes(&feeds, &prog, limit);
            let items: Vec<Value> = eps
                .into_iter()
                .map(|ev| {
                    let uri =
                        super::radio_podcasts::episode_track_uri(&feeds, &ev.episode.id, &ev.episode.url);
                    let f_url = feeds
                        .iter()
                        .find(|f| f.id == ev.feed_id)
                        .map(|f| f.url.clone())
                        .unwrap_or_else(|| ev.episode.url.clone());
                    json!({
                        "uri": ev.episode.url,
                        "page": f_url,
                        "title": ev.episode.title,
                        "artist": ev.feed_title,
                        "image": ev.episode.image,
                        "kind": "track",
                        "site": "Podcasts",
                        "playable": uri,
                        "ep_id": ev.episode.id,
                        "position_ms": ev.position_ms,
                        "duration_ms": ev.episode.duration_ms,
                        "published": ev.episode.published,
                        "feed_id": ev.feed_id,
                        "also_on": [],
                    })
                })
                .collect();
            return Json(json!({ "section": "podcasts", "items": items })).into_response();
        }
    }
    if name == "tag" {
        let labels = q.labels.unwrap_or_default();
        if labels.trim().is_empty() {
            return Json(json!({ "section": "tag", "items": [], "tags": [], "note": "No tag given." }))
                .into_response();
        }
        let key = format!(
            "tag|{labels}|{limit}|{}|{}|{mem_base}",
            active.cache_key(),
            order.join(",")
        );
        if let Some((at, v)) = kept().lock().expect("home kept").get(&key) {
            if at.elapsed() < TTL {
                return Json(v.clone()).into_response();
            }
        }
        let Some(c) = client(&p) else {
            return Json(json!({
                "section": "tag",
                "items": [],
                "tags": [],
                "error": "Pinakes can't be reached from this phone"
            }))
            .into_response();
        };
        let query = SearchQuery {
            tags: Some(labels),
            match_: Some("all".into()),
            facet: Some("tags".into()),
            collapse: Some("group".into()),
            limit: Some(limit * 3),
            ..Default::default()
        };
        let v = match c.search(&query).await {
            Ok(page) => {
                let tags: Vec<(String, i64)> = page
                    .facets
                    .as_ref()
                    .map(|f| f.tags.iter().map(|t| (t.label.clone(), t.count)).collect())
                    .unwrap_or_default();
                let local_data = data::load(&p).unwrap_or_default();
                let (items, identity_pending) =
                    merge_tag_cards(&p, &local_data, &page.items, &order, active, limit);
                let note = if items.is_empty() {
                    if page.items.is_empty() {
                        Some("Nothing carries all of these tags yet.")
                    } else {
                        Some("None of these play on your connected services here.")
                    }
                } else {
                    None
                };
                json!({
                    "section": "tag",
                    "items": items,
                    "tags": tags,
                    "note": note,
                    "identity_pending": identity_pending,
                })
            }
            Err(e) => {
                return Json(json!({ "section": "tag", "items": [], "tags": [], "error": e.to_string() }))
                    .into_response();
            }
        };
        if !v["identity_pending"].as_bool().unwrap_or(false) {
            kept()
                .lock()
                .expect("home kept")
                .insert(key, (Instant::now(), v.clone()));
        }
        return Json(v).into_response();
    }
    let me = p
        .pubky
        .as_deref()
        .map(|k| k.strip_prefix("pubky").unwrap_or(k).to_string());
    if name == "yours" && me.is_none() {
        return Json(json!({"section": "yours", "items": [], "needs": "pubky"})).into_response();
    }
    if name == "following" && me.is_none() {
        return Json(json!({"section": "following", "items": [], "collections": []})).into_response();
    }
    // Songs / albums / artists need a service connected; tags / podcasts / new-collections / yours don't
    if matches!(
        name.as_str(),
        "trending-songs" | "trending-albums" | "trending-artists" | "new"
    ) && !active.any()
    {
        return Json(json!({"section": name, "items": []})).into_response();
    }
    let cache_ok = !matches!(name.as_str(), "trending-songs" | "new" | "following" | "yours");
    let key = format!(
        "{name}|{window}|{limit}|{}|{}|{}|{mem_base}",
        active.cache_key(),
        order.join(","),
        me.as_deref().unwrap_or("")
    );
    if cache_ok {
        if let Some((at, v)) = kept().lock().expect("home kept").get(&key) {
            if at.elapsed() < TTL {
                return Json(v.clone()).into_response();
            }
        }
    }
    if name == "new-collections" {
        let Some(d) = disc.as_ref() else {
            return Json(json!({
                "section": name,
                "items": [],
                "collections": [],
                "error": "Pubky can't be reached from this phone"
            }))
            .into_response();
        };
        let (collections, partial) = match music_collections(d, me.as_deref(), limit).await {
            Ok(found) => found,
            Err(e) => {
                return Json(json!({
                    "section": name,
                    "items": [],
                    "collections": [],
                    "error": e
                }))
                .into_response();
            }
        };
        let empty = collections.is_empty();
        let incomplete = partial.is_some();
        let mut v = json!({
            "section": name,
            "items": [],
            "collections": collections,
        });
        if empty {
            v["note"] =
                json!("No public collections on Pubky yet. Share a collection or follow people on Pubky.");
        }
        if incomplete {
            v["partial"] = json!(true);
        }
        if cache_ok && !incomplete {
            kept()
                .lock()
                .expect("home kept")
                .insert(key, (Instant::now(), v.clone()));
        }
        return Json(v).into_response();
    }
    if name == "podcasts" {
        let Some(c) = client(&p) else {
            return Json(json!({
                "section": "podcasts",
                "items": [],
                "note": "Subscribe to podcasts in Search or Settings › Music services to see new episodes here."
            }))
            .into_response();
        };
        let v = match c
            .search(&SearchQuery {
                limit: Some(limit * 3),
                ..SearchQuery::trending("PodcastSeries", &window)
            })
            .await
        {
            Ok(page) => {
                let items: Vec<Value> = page
                    .items
                    .iter()
                    .filter(|c| c.is_ok())
                    .map(|c| {
                        let url = c
                            .also_on
                            .iter()
                            .find(|a| !a.uri.is_empty())
                            .map(|a| a.uri.as_str())
                            .unwrap_or(c.uri.as_str());
                        json!({
                            "uri": url,
                            "page": url,
                            "title": c.name,
                            "artist": c.artist_hint(),
                            "description": c.description,
                            "image": c.image.as_deref().filter(|u| u.starts_with("https://")),
                            "kind": "podcast",
                            "site": c.site,
                            "pinakes_id": c.id,
                            "also_on": [],
                        })
                    })
                    .take(limit)
                    .collect();
                json!({ "section": "podcasts", "items": items })
            }
            Err(_) => json!({
                "section": "podcasts",
                "items": [],
                "note": "Subscribe to podcasts in Search or Settings › Music services to see new episodes here."
            }),
        };
        if v["items"].as_array().is_some_and(|a| !a.is_empty()) {
            kept()
                .lock()
                .expect("home kept")
                .insert(key, (Instant::now(), v.clone()));
        }
        return Json(v).into_response();
    }
    let Some(c) = client(&p) else {
        return Json(
            json!({"section": name, "items": [], "error": "Pinakes can't be reached from this phone"}),
        )
        .into_response();
    };
    let trending = |t: &str| SearchQuery {
        limit: Some(limit * 3),
        ..SearchQuery::trending(t, &window)
    };
    let query = match name.as_str() {
        "trending-songs" => trending("MusicRecording"),
        "trending-albums" => trending("MusicAlbum"),
        "trending-artists" => trending("MusicGroup"),
        "tags" => SearchQuery {
            type_: Some("MusicRecording".into()),
            facet: Some("tags".into()),
            limit: Some(1),
            // The tags people gave, not the genres of an imported catalogue
            referenced: true,
            ..Default::default()
        },
        "following" => SearchQuery {
            reach: Some("following".into()),
            viewer: me.clone(),
            sort: Some("recent".into()),
            limit: Some(limit * 3),
            ..Default::default()
        },
        "yours" => SearchQuery {
            author: me.clone(),
            sort: Some("recent".into()),
            limit: Some(limit * 3),
            ..Default::default()
        },
        _ => SearchQuery {
            type_: Some("MusicRecording,MusicAlbum,MusicGroup".into()),
            sort: Some("recent".into()),
            limit: Some(limit * 3),
            // (newer versions of Pinakes list catalogue cards here too, after the others)
            referenced: true,
            ..Default::default()
        },
    };
    let (owned_uris, owned_pairs) =
        if matches!(name.as_str(), "trending-songs" | "new" | "following" | "yours") {
            known_track_keys(&p)
        } else {
            Default::default()
        };
    let dedup = matches!(name.as_str(), "trending-songs" | "new" | "following");
    let v = match c.search(&query).await {
        Ok(page) => match name.as_str() {
            "tags" => {
                let tags: Vec<(String, i64)> = page
                    .facets
                    .as_ref()
                    .map(|f| f.tags.iter().map(|t| (t.label.clone(), t.count)).collect())
                    .unwrap_or_default();
                json!({"section": "tags", "items": [], "tags": tags})
            }
            _ => {
                let items: Vec<Value> = page
                    .items
                    .iter()
                    .filter(|c| c.is_ok())
                    .filter(|c| {
                        !(dedup && kind_of(c) == Some("track") && is_known_song(c, &owned_uris, &owned_pairs))
                    })
                    .filter_map(|c| {
                        item_of(c, &order, active).or_else(|| {
                            (name == "yours")
                                .then(|| card_matches_phone_song(c, &owned_uris))
                                .flatten()
                        })
                    })
                    .take(limit)
                    .collect();
                json!({"section": name, "items": items})
            }
        },
        // (said, and not kept: it is asked again next time)
        Err(e) => return Json(json!({"section": name, "items": [], "error": e.to_string()})).into_response(),
    };
    if cache_ok {
        kept()
            .lock()
            .expect("home kept")
            .insert(key, (Instant::now(), v.clone()));
    }
    Json(v).into_response()
}

#[cfg(test)]
mod tests {
    use super::super::tidal;
    use super::*;

    fn card(v: Value) -> Card {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn a_card_shows_with_a_link_on_a_service_the_phone_plays() {
        let active = |tidal: bool, qobuz: bool| ActiveSources {
            tidal,
            qobuz,
            jamendo: false,
            audius: false,
            archive: false,
            podcasts: false,
            radio: false,
        };
        let song = card(
            json!({"id": "r1", "uri": "https://musicbrainz.org/recording/x", "status": "ok", "type": "MusicRecording",
            "name": "Says", "image": "https://img/x.jpg",
            "also_on": [{"uri": "https://tidal.com/browse/track/42"}, {"uri": "https://open.qobuz.com/track/7"}]}),
        );
        let order: Vec<String> = vec!["tidal".into(), "qobuz".into()];
        let it = item_of(&song, &order, active(true, false)).unwrap();
        assert_eq!(it["playable"], "tidal:track:42");
        assert_eq!(it["kind"], "track");
        let it = item_of(&song, &order, active(false, true)).unwrap();
        assert_eq!(it["playable"], "qobuz:track:7");
        let it = item_of(&song, &["qobuz".into(), "tidal".into()], active(true, true)).unwrap();
        assert_eq!(
            it["playable"], "qobuz:track:7",
            "phone play order prefers Qobuz when placed before TIDAL"
        );
        let it = item_of(&song, &order, active(true, true)).unwrap();
        assert_eq!(
            it["playable"], "tidal:track:42",
            "phone play order prefers TIDAL when placed before Qobuz"
        );
        assert!(
            item_of(&song, &order, active(false, false)).is_none(),
            "no service here: not shown"
        );
        let album = card(
            json!({"id": "a1", "uri": "https://musicbrainz.org/release-group/y", "status": "ok", "type": "MusicAlbum",
            "name": "Spaces", "also_on": [{"uri": "https://tidal.com/browse/track/42"}]}),
        );
        assert!(item_of(&album, &order, active(true, true)).is_none());
        let both = card(
            json!({"id": "a2", "uri": "https://musicbrainz.org/release-group/z", "status": "ok", "type": "MusicAlbum",
            "name": "Spaces", "also_on": [{"uri": "https://open.qobuz.com/track/7"}, {"uri": "https://tidal.com/browse/album/5"}]}),
        );
        let first_qobuz = ["qobuz".into(), "tidal".into()];
        let it = item_of(&both, &first_qobuz, active(true, true)).unwrap();
        assert_eq!(it["page"], "https://tidal.com/browse/album/5");
        let other = card(
            json!({"id": "o", "uri": "https://tidal.com/browse/track/1", "status": "ok", "type": "Movie"}),
        );
        assert!(item_of(&other, &order, active(true, true)).is_none());
        let plain = card(
            json!({"id": "p", "uri": "https://tidal.com/browse/album/5", "status": "ok", "type": "MusicAlbum",
            "name": "A", "image": "http://img/a.jpg"}),
        );
        assert_eq!(
            item_of(&plain, &order, active(true, false)).unwrap()["image"],
            Value::Null
        );
    }

    #[tokio::test]
    async fn phone_discover_serves_extended_sections_and_dedups_owned_and_bookmarked() {
        use axum::{routing::get, Json, Router};
        let pinakes = Router::new().route(
            "/v1/search",
            get(|Query(q): Query<std::collections::HashMap<String, String>>| async move {
                let t = q.get("type").map(String::as_str).unwrap_or("");
                let items = if t == "PodcastSeries" {
                    vec![json!({
                        "id": "pod-1",
                        "uri": "https://example.com/pod/1",
                        "status": "ok",
                        "type": "PodcastSeries",
                        "name": "Tape Notes"
                    })]
                } else {
                    vec![
                        json!({
                            "id": "r-own",
                            "uri": "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Owned On Phone",
                            "also_on": [{"uri": "https://tidal.com/browse/track/10"}]
                        }),
                        json!({
                            "id": "r-bm",
                            "uri": "https://tidal.com/browse/track/20",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Bookmarked Song"
                        }),
                        json!({
                            "id": "r-fresh",
                            "uri": "https://tidal.com/browse/track/30",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Fresh Phone Track"
                        }),
                    ]
                };
                let facets = if q.get("facet").map(String::as_str) == Some("tags") {
                    Some(json!({"tags": [{"label": "dub", "count": 5}]}))
                } else {
                    None
                };
                Json(json!({"items": items, "facets": facets, "total": items.len()}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let pin_srv = tokio::spawn(async move { axum::serve(listener, pinakes).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        // Seed a phone song with canonical MBID in music/songs.json before opening Phone
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![super::super::songs::Song {
                id: 1,
                file: "a.flac".into(),
                title: "Owned On Phone".into(),
                artists: vec!["Artist".into()],
                album: None,
                album_artist: None,
                year: None,
                track_no: None,
                disc_no: None,
                duration_ms: Some(180_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 100,
                cover: None,
                canonical: Some(
                    "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111".into(),
                ),
            }])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: Some("pubkyzswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o".into()),
            tidal: Default::default(),
        })
        .unwrap();
        pm_sources::tidal::full::update(p.store.as_ref(), |st| {
            st.enabled = true;
            st.session = Some(pm_sources::tidal::full::Session {
                access_token: "tok".into(),
                refresh_token: None,
                expires_at: i64::MAX,
                user_id: Some("1".into()),
                country: "US".into(),
                session_id: None,
                from: None,
                client: pm_sources::tidal::full::ClientKind::Device,
                unconfirmed: false,
                named_client: None,
            });
        });
        assert!(tidal::streams(&p), "tidal sign-in is active");
        super::super::data::change(&p, |l| {
            l.bookmarks
                .insert("https://tidal.com/browse/track/20".into(), 100);
        })
        .unwrap();

        let cfg = pm_pubky::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}"),
            user_agent_contact: "test".into(),
            ..Default::default()
        };
        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&cfg).unwrap(),
            pm_pubky::NexusClient::new(&cfg).unwrap(),
        ));

        let body_json = |resp: Response| async move {
            assert_eq!(resp.status(), StatusCode::OK);
            let b = axum::body::to_bytes(resp.into_body(), 1024 * 64).await.unwrap();
            serde_json::from_slice::<Value>(&b).unwrap()
        };

        super::super::data::TEST_DISCOVERY
            .scope(disc, async {
                let v = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("trending-songs".into()),
                        Query(HomeQuery::default()),
                    )
                    .await,
                )
                .await;
                let titles: Vec<&str> = v["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|x| x["title"].as_str())
                    .collect();
                assert_eq!(titles, vec!["Fresh Phone Track"], "{v}");

                let tags_v = body_json(
                    explore_section(State(p.clone()), Path("tags".into()), Query(HomeQuery::default())).await,
                )
                .await;
                assert_eq!(tags_v["tags"][0][0], "dub", "{tags_v}");

                let pod_v = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("podcasts".into()),
                        Query(HomeQuery::default()),
                    )
                    .await,
                )
                .await;
                assert_eq!(pod_v["items"][0]["title"], "Tape Notes", "{pod_v}");

                // Yours keeps songs already in phone library / bookmarks
                let yours_v = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("yours".into()),
                        Query(HomeQuery::default()),
                    )
                    .await,
                )
                .await;
                assert!(
                    yours_v["items"].as_array().unwrap().len() >= 2,
                    "yours preserves owned/bookmarked: {yours_v}"
                );
            })
            .await;

        pin_srv.abort();
        p.close();
    }
}
