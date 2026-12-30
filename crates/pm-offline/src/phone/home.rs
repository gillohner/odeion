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
        "MusicRecording" | "MusicComposition" => Some("track"),
        "MusicAlbum" | "MusicRelease" => Some("album"),
        "MusicGroup" | "Person" => Some("artist"),
        "MusicPlaylist" => Some("playlist"),
        _ => None,
    }
}

fn short_key(id: &str) -> String {
    let total = id.chars().count();
    if total > 10 {
        let head: String = id.chars().take(4).collect();
        let tail: String = id.chars().skip(total - 4).collect();
        format!("{head}…{tail}")
    } else {
        id.to_string()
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
    let l_res = super::data::load(p);
    let card_keys = super::song_ids::keys_for_uri(
        p,
        super::song_ids::LocalSnapshot::from_result(&l_res),
        &c.uri,
        Some(c),
    )
    .to_strings();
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
async fn merge_tag_cards(
    p: &Arc<Phone>,
    l: &data::Local,
    cards: &[Card],
    order: &[String],
    active: ActiveSources,
    limit: usize,
    disc: Option<&pm_pubky::Discovery>,
) -> (Vec<Value>, bool, bool) {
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
        let (sources, local) = if kind == "playlist" {
            (Vec::new(), None)
        } else {
            card_sources(p, c, kind, order, active)
        };
        if kind != "playlist" && sources.iter().all(|s| !s.available) {
            continue;
        }
        let keys =
            super::song_ids::keys_for_uri(p, super::song_ids::LocalSnapshot::Ready(l), &c.uri, Some(c));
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
    let mut author_ids: Vec<String> = out
        .iter()
        .filter(|it| it["kind"] == "playlist" && it["artist"].is_null())
        .filter_map(|it| it["uri"].as_str().and_then(pm_pubky::schemas::post_key_and_id))
        .map(|(author, _)| author)
        .collect();
    author_ids.sort();
    author_ids.dedup();
    let mut author_failed = false;
    if !author_ids.is_empty() {
        if let Some(d) = disc {
            match tokio::time::timeout(Duration::from_secs(3), d.nexus().users_by_ids(&author_ids, None))
                .await
            {
                Ok(Ok(users)) => {
                    let by_id: HashMap<String, String> = users
                        .into_iter()
                        .map(|u| {
                            let id = u.details.id;
                            let name = u.details.name.trim().to_string();
                            let shown = if name.is_empty() { short_key(&id) } else { name };
                            (id, shown)
                        })
                        .collect();
                    for it in &mut out {
                        if it["kind"] == "playlist" && it["artist"].is_null() {
                            if let Some((author, _)) =
                                it["uri"].as_str().and_then(pm_pubky::schemas::post_key_and_id)
                            {
                                let shown = by_id.get(&author).cloned().unwrap_or_else(|| short_key(&author));
                                it["artist"] = json!(shown);
                            }
                        }
                    }
                }
                _ => author_failed = true,
            }
        } else {
            author_failed = true;
        }
    }
    (out, identity_pending, author_failed)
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
const COLLECTION_COVER_ITEM_CAP: usize = 12;
const COLLECTION_LOOKUP_CAP: usize = 48;

struct RawHomeCollection {
    user: String,
    id: String,
    link: String,
    name: String,
    description: Option<String>,
    items: usize,
    item_uris: Vec<String>,
    updated_at: i64,
}

fn ok_cover_url(u: &str) -> bool {
    u.starts_with("https://") || u.starts_with("/v1/")
}

fn local_cover_for_uri(
    p: &Phone,
    song_by_uri: &HashMap<String, &super::songs::Song>,
    raw_uri: &str,
) -> Option<String> {
    let norm = norm_uri(raw_uri);
    if let Some(s) = song_by_uri.get(&norm) {
        if s.cover.is_some() {
            if let Some(aid) = s.album_id() {
                return Some(format!("/v1/library/albums/{aid}/cover"));
            }
        }
    }
    if let Some(img) = p
        .isrc_cache
        .entry(raw_uri)
        .and_then(|e| e.meta.image)
        .filter(|u| ok_cover_url(u))
    {
        return Some(img);
    }
    if let Some(img) = p
        .names
        .get(&super::describe::cache_key(raw_uri))
        .or_else(|| p.names.get(raw_uri))
        .and_then(|n| n.image)
        .filter(|u| ok_cover_url(u))
    {
        return Some(img);
    }
    if let Some((svc, "track", sid)) = super::item::service_item_for_phone_url(p, raw_uri) {
        if let Some(img) = super::item::cached_service_track_now_for(p, svc, &sid)
            .and_then(|m| m.image)
            .filter(|u| ok_cover_url(u))
        {
            return Some(img);
        }
    }
    None
}

async fn music_collections(
    d: &pm_pubky::Discovery,
    follower: Option<&str>,
    skip_author: Option<&str>,
    want: usize,
) -> Result<(Vec<RawHomeCollection>, Option<String>), String> {
    let mut collections = Vec::new();
    let mut seen = HashSet::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    for page in 0..COLLECTION_PAGES {
        let ask = d
            .nexus()
            .collections(follower, page * pm_pubky::nexus::STREAM_PAGE);
        let posts = match tokio::time::timeout_at(deadline, ask).await {
            Ok(Ok(posts)) => posts,
            failed => {
                let error = match failed {
                    Ok(Err(e)) => pm_pubky::discovery::clean_nexus_error("phone collections", &e),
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
                .filter(|d| !d.is_empty())
                .map(str::to_string);
            let items_arr = content["items"].as_array();
            let items = items_arr.map_or(0, Vec::len);
            let item_uris = items_arr
                .into_iter()
                .flatten()
                .filter_map(|it| it["uri"].as_str().map(str::trim).filter(|u| !u.is_empty()))
                .take(COLLECTION_COVER_ITEM_CAP)
                .map(str::to_string)
                .collect();
            let updated_at = pm_pubky::v1::micros_of(&id).unwrap_or(0);
            collections.push(RawHomeCollection {
                user,
                id,
                link: details.uri,
                name,
                description,
                items,
                item_uris,
                updated_at,
            });
            if collections.len() >= want {
                break;
            }
        }
        if collections.len() >= want {
            break;
        }
    }
    collections.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.name.cmp(&b.name)));
    collections.truncate(want);
    Ok((collections, None))
}

fn local_follow_map(p: &Phone) -> HashMap<String, bool> {
    let now_secs = pm_pubky::ids::now_micros() / 1_000_000;
    data::load(p)
        .ok()
        .map(|l| {
            l.following
                .iter()
                .filter(|(k, f)| {
                    now_secs.saturating_sub(f.at) <= 3600
                        || l.follow_aside.contains_key(*k)
                        || l.pending
                            .iter()
                            .any(|op| matches!(op, data::Pending::Follow { id: x, .. } if x == *k))
                })
                .map(|(k, f)| (k.clone(), f.on))
                .collect()
        })
        .unwrap_or_default()
}

async fn hydrate_collections(
    p: &Phone,
    d: &pm_pubky::Discovery,
    pinakes: Option<&PinakesClient>,
    raw: Vec<RawHomeCollection>,
    viewer: Option<&str>,
    local_follow: &HashMap<String, bool>,
) -> (Vec<Value>, bool) {
    if raw.is_empty() {
        return (Vec::new(), false);
    }
    let all_songs = p.songs.list();
    let song_by_uri: HashMap<String, &super::songs::Song> = all_songs
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (norm_uri(u), s)))
        .collect();

    let mut per_col_covers: Vec<Vec<Option<String>>> = Vec::with_capacity(raw.len());
    let mut have_distinct: Vec<HashSet<String>> = Vec::with_capacity(raw.len());
    for c in &raw {
        let mut slots = Vec::with_capacity(c.item_uris.len());
        let mut distinct = HashSet::new();
        for u in &c.item_uris {
            let local = local_cover_for_uri(p, &song_by_uri, u);
            if let Some(ref img) = local {
                distinct.insert(img.clone());
            }
            slots.push(local);
        }
        per_col_covers.push(slots);
        have_distinct.push(distinct);
    }

    // Fill missing URIs round-robin by item position across all collections so later collections
    // still get cover lookups even when earlier ones have many uncached items.
    let mut missing_uris: Vec<String> = Vec::new();
    let mut missing_seen: HashSet<String> = HashSet::new();
    for item_idx in 0..COLLECTION_COVER_ITEM_CAP {
        if missing_uris.len() >= COLLECTION_LOOKUP_CAP {
            break;
        }
        for ((c, slots), distinct) in raw.iter().zip(&per_col_covers).zip(&have_distinct) {
            if missing_uris.len() >= COLLECTION_LOOKUP_CAP {
                break;
            }
            if distinct.len() >= 4 {
                continue;
            }
            let Some(u) = c.item_uris.get(item_idx) else {
                continue;
            };
            if slots.get(item_idx).is_some_and(Option::is_some) {
                continue;
            }
            let nu = norm_uri(u);
            if missing_seen.insert(nu) {
                missing_uris.push(u.clone());
            }
        }
    }

    let mut authors: Vec<String> = raw.iter().map(|c| c.user.clone()).collect();
    authors.sort();
    authors.dedup();

    let lookup_pinakes = pinakes.unwrap_or_else(|| d.pinakes());
    let lookup_fut = async {
        if missing_uris.is_empty() {
            Ok(Ok(Vec::new()))
        } else {
            tokio::time::timeout(Duration::from_secs(4), lookup_pinakes.lookup(&missing_uris)).await
        }
    };
    let profiles_fut = tokio::time::timeout(Duration::from_secs(4), d.nexus().users_by_ids(&authors, viewer));
    let (lookup_res, profiles_res) = tokio::join!(lookup_fut, profiles_fut);

    let mut partial = false;
    let mut pin_covers: HashMap<String, String> = HashMap::new();
    match lookup_res {
        Ok(Ok(cards)) => {
            for card in cards {
                if !card.is_ok() {
                    continue;
                }
                let Some(img) = card.image.as_deref().filter(|u| u.starts_with("https://")) else {
                    continue;
                };
                p.isrc_cache.save_card(
                    &card.uri,
                    &card,
                    Some(&super::song_ids::CachedLinkMeta {
                        title: card.name.clone(),
                        artist: card.artist_hint(),
                        album: card.album.clone(),
                        album_id: None,
                        image: Some(img.to_string()),
                        duration_ms: pm_pubky::song_identity::card_duration_ms(&card),
                    }),
                );
                pin_covers
                    .entry(norm_uri(&card.uri))
                    .or_insert_with(|| img.to_string());
                for a in &card.also_on {
                    pin_covers
                        .entry(norm_uri(&a.uri))
                        .or_insert_with(|| img.to_string());
                }
            }
        }
        _ => {
            if !missing_uris.is_empty() {
                partial = true;
            }
        }
    }

    let (views, nexus_ok) = match profiles_res {
        Ok(Ok(list)) => (
            list.into_iter().map(|u| (u.details.id.clone(), u)).collect(),
            true,
        ),
        _ => {
            partial = true;
            (HashMap::new(), false)
        }
    };

    let out = raw
        .into_iter()
        .zip(per_col_covers)
        .map(|(c, slots)| {
            let mut covers: Vec<String> = Vec::new();
            for (u, local) in c.item_uris.iter().zip(slots) {
                let found = local.or_else(|| pin_covers.get(&norm_uri(u)).cloned());
                if let Some(img) = found {
                    if !covers.contains(&img) {
                        covers.push(img);
                        if covers.len() == 4 {
                            break;
                        }
                    }
                }
            }
            let view = views.get(&c.user);
            let by = view
                .map(|u| u.details.name.trim().to_string())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| short_key(&c.user));
            let local_fol = local_follow.get(&c.user).copied();
            let follow_known = local_fol.is_some() || nexus_ok;
            let following = local_fol
                .or_else(|| {
                    nexus_ok
                        .then(|| view.and_then(|u| u.relationship.as_ref()).map(|r| r.following))
                        .flatten()
                })
                .unwrap_or(false);
            let owner = nexus_ok.then(|| {
                json!({
                    "id": c.user,
                    "name": by,
                    "avatar": Value::Null,
                    "you": viewer == Some(c.user.as_str()),
                    "following": following,
                    "known": view.is_some(),
                    "follow_known": follow_known,
                })
            });
            json!({
                "user": c.user,
                "id": c.id,
                "link": c.link,
                "name": c.name,
                "description": c.description,
                "items": c.items,
                "covers": covers,
                "updated_at": c.updated_at,
                "owner": owner,
                "reason": format!("shared by {by}"),
            })
        })
        .collect();
    (out, partial)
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
                let (items, identity_pending, author_failed) = merge_tag_cards(
                    &p,
                    &local_data,
                    &page.items,
                    &order,
                    active,
                    limit,
                    disc.as_deref(),
                )
                .await;
                let note = if items.is_empty() {
                    if page.items.is_empty() {
                        Some("Nothing carries all of these tags yet.")
                    } else {
                        Some("None of these play on your connected services here.")
                    }
                } else {
                    None
                };
                let mut v = json!({
                    "section": "tag",
                    "items": items,
                    "tags": tags,
                    "note": note,
                    "identity_pending": identity_pending,
                });
                if author_failed {
                    v["partial"] = json!(true);
                }
                v
            }
            Err(e) => {
                return Json(json!({ "section": "tag", "items": [], "tags": [], "error": e.to_string() }))
                    .into_response();
            }
        };
        if !v["identity_pending"].as_bool().unwrap_or(false) && !v["partial"].as_bool().unwrap_or(false) {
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
        .map(|k| {
            let trimmed = k.trim();
            trimmed
                .strip_prefix("pubky")
                .unwrap_or(trimmed)
                .to_ascii_lowercase()
        })
        .filter(|k| !k.is_empty());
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
    let pinakes = client(&p);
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
        let (raw, stream_partial) = match music_collections(d, None, me.as_deref(), limit).await {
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
        let local_follow = local_follow_map(&p);
        let (collections, hydrate_partial) =
            hydrate_collections(&p, d, pinakes.as_ref(), raw, me.as_deref(), &local_follow).await;
        let empty = collections.is_empty();
        let incomplete = stream_partial.is_some() || hydrate_partial;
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
    let Some(c) = pinakes else {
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
    if name == "following" {
        let local_follow = local_follow_map(&p);
        let cols_fut = async {
            match disc.as_ref() {
                Some(d) => match music_collections(d, me.as_deref(), me.as_deref(), limit).await {
                    Ok((raw, stream_partial)) => {
                        let (hydrated, hydrate_partial) =
                            hydrate_collections(&p, d, Some(&c), raw, me.as_deref(), &local_follow).await;
                        let cols: Vec<Value> = hydrated
                            .into_iter()
                            .filter(|col| {
                                let user = col["user"].as_str().unwrap_or_default();
                                if let Some(&on) = local_follow.get(user) {
                                    return on;
                                }
                                let owner = &col["owner"];
                                if owner["follow_known"].as_bool() == Some(true) {
                                    return owner["following"].as_bool() == Some(true);
                                }
                                true
                            })
                            .collect();
                        (cols, None, stream_partial.is_some() || hydrate_partial)
                    }
                    Err(e) => (Vec::new(), Some(e), true),
                },
                None => (Vec::new(), None, false),
            }
        };
        let (items_res, (collections, cols_err, cols_partial)) = tokio::join!(c.search(&query), cols_fut);
        let (items, items_err) = match items_res {
            Ok(page) => {
                let items: Vec<Value> = page
                    .items
                    .iter()
                    .filter(|c| {
                        c.is_ok()
                            && kind_of(c) != Some("playlist")
                            && pm_pubky::schemas::post_key_and_id(&c.uri).is_none()
                    })
                    .filter(|c| !(kind_of(c) == Some("track") && is_known_song(c, &owned_uris, &owned_pairs)))
                    .filter_map(|c| item_of(c, &order, active))
                    .take(limit)
                    .collect();
                (items, None)
            }
            Err(e) => (Vec::new(), Some(e.to_string())),
        };
        if items.is_empty() && collections.is_empty() {
            if let Some(err) = items_err.as_ref().or(cols_err.as_ref()) {
                return Json(json!({
                    "section": "following",
                    "items": [],
                    "collections": [],
                    "error": err,
                }))
                .into_response();
            }
        }
        let mut v = json!({
            "section": "following",
            "items": items,
            "collections": collections,
        });
        if items_err.is_some() || cols_partial {
            v["partial"] = json!(true);
        }
        return Json(v).into_response();
    }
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
            ..Default::default()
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

    #[tokio::test]
    async fn phone_discover_new_collections_and_following_include_covers_and_owner_names() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";
        const ME: &str = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
        let col_new = pm_pubky::ids::timestamp_id(1_700_000_000_000_000);
        let col_fol = pm_pubky::ids::timestamp_id(1_700_000_000_100_000);
        let col_new_c = col_new.clone();
        let col_fol_c = col_fol.clone();
        const LOCAL_REC: &str = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
        const PIN_TRACK: &str = "https://tidal.com/browse/track/777";
        const PIN_ALBUM: &str = "https://open.qobuz.com/album/888";

        let fail_lookup = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fail_flag = fail_lookup.clone();

        let srv = Router::new()
            .route(
                "/v0/stream/posts",
                get(
                    move |Query(q): Query<std::collections::HashMap<String, String>>| {
                        let col_new = col_new_c.clone();
                        let col_fol = col_fol_c.clone();
                        async move {
                            let src = q.get("source").map(String::as_str).unwrap_or("");
                            let skip: u32 = q.get("skip").and_then(|s| s.parse().ok()).unwrap_or(0);
                            if skip > 0 {
                                return Json(json!([]));
                            }
                            let id = if src == "following" { col_fol } else { col_new };
                            let name = if src == "following" {
                                "Followed Dub"
                            } else {
                                "Fresh Ambient"
                            };
                            let content = json!({
                                "name": name,
                                "description": "Night tape",
                                "items": [
                                    { "uri": LOCAL_REC },
                                    { "uri": PIN_TRACK },
                                    { "uri": PIN_ALBUM }
                                ]
                            })
                            .to_string();
                            Json(json!([{
                                "details": {
                                    "id": id,
                                    "author": ALICE,
                                    "uri": format!("pubky://{ALICE}/pub/social/v1/posts/{id}"),
                                    "content": content,
                                    "indexed_at": 1_700_000_000_000i64
                                }
                            }]))
                        }
                    },
                ),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(|Json(body): Json<Value>| async move {
                    let ids = body["user_ids"].as_array().cloned().unwrap_or_default();
                    let out: Vec<Value> = ids
                        .into_iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .filter(|id| id == ALICE)
                        .map(|id| {
                            json!({
                                "details": { "id": id, "name": "Alice", "links": [] },
                                "relationship": { "following": true, "followed_by": false },
                                "counts": { "followers": 3, "following": 1 }
                            })
                        })
                        .collect();
                    Json(json!(out))
                }),
            )
            .route(
                "/v1/resources/lookup",
                post(move |Json(body): Json<Value>| {
                    let fail_flag = fail_flag.clone();
                    async move {
                        if fail_flag.load(std::sync::atomic::Ordering::SeqCst) {
                            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": "down" })))
                                .into_response();
                        }
                        let uris = body["uris"].as_array().cloned().unwrap_or_default();
                        let mut cards = Vec::new();
                        for u in uris.iter().filter_map(|x| x.as_str()) {
                            if u == PIN_TRACK {
                                cards.push(json!({
                                    "id": "c-trk",
                                    "uri": PIN_TRACK,
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Track 777",
                                    "image": "https://img.example/cover1.jpg"
                                }));
                            } else if u == PIN_ALBUM {
                                cards.push(json!({
                                    "id": "c-alb",
                                    "uri": PIN_ALBUM,
                                    "status": "ok",
                                    "type": "MusicAlbum",
                                    "name": "Album 888",
                                    "image": "https://img.example/cover2.jpg"
                                }));
                            }
                        }
                        Json(json!(cards)).into_response()
                    }
                }),
            )
            .route(
                "/v1/search",
                get({
                    let col_fol = col_fol.clone();
                    move |Query(q): Query<std::collections::HashMap<String, String>>| {
                        let col_fol = col_fol.clone();
                        async move {
                            if q.get("reach").map(String::as_str) == Some("following") {
                                Json(json!({
                                    "items": [
                                        {
                                            "id": "pl-dup",
                                            "uri": format!("pubky://{ALICE}/pub/social/v1/posts/{col_fol}"),
                                            "status": "ok",
                                            "type": "MusicPlaylist",
                                            "name": "Followed Dub"
                                        },
                                        {
                                            "id": "r-fol",
                                            "uri": "https://tidal.com/browse/track/55",
                                            "status": "ok",
                                            "type": "MusicRecording",
                                            "name": "Followed Song"
                                        }
                                    ],
                                    "total": 2
                                }))
                            } else {
                                Json(json!({ "items": [], "total": 0 }))
                            }
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_task = tokio::spawn(async move { axum::serve(listener, srv).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let local_song = super::super::songs::Song {
            id: 7,
            file: "local.flac".into(),
            title: "Local Song".into(),
            artists: vec!["Local Artist".into()],
            album: Some("Local Album".into()),
            album_artist: None,
            year: None,
            track_no: None,
            disc_no: None,
            duration_ms: Some(180_000),
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            bytes: 100,
            cover: Some("covers/7.jpg".into()),
            canonical: Some(LOCAL_REC.into()),
        };
        let local_cover = format!("/v1/library/albums/{}/cover", local_song.album_id().unwrap());
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![local_song]).unwrap(),
        )
        .unwrap();

        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: Some(format!("pubky{ME}")),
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
                clear_cache();
                fail_lookup.store(true, std::sync::atomic::Ordering::SeqCst);
                let nc_partial = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("new-collections".into()),
                        Query(HomeQuery::default()),
                    )
                    .await,
                )
                .await;
                assert_eq!(nc_partial["partial"], true, "{nc_partial}");
                assert_eq!(
                    nc_partial["collections"][0]["reason"], "shared by Alice",
                    "{nc_partial}"
                );
                assert_eq!(
                    nc_partial["collections"][0]["covers"],
                    json!([local_cover]),
                    "{nc_partial}"
                );

                // Partial result was not cached, so next read recovers all covers via Pinakes lookup.
                fail_lookup.store(false, std::sync::atomic::Ordering::SeqCst);
                let nc = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("new-collections".into()),
                        Query(HomeQuery::default()),
                    )
                    .await,
                )
                .await;
                assert!(nc["partial"].is_null(), "recovered read is not partial: {nc}");
                let col = &nc["collections"][0];
                assert_eq!(col["reason"], "shared by Alice", "{nc}");
                assert_eq!(col["owner"]["name"], "Alice", "{nc}");
                assert_eq!(col["owner"]["known"], true, "{nc}");
                let covers = col["covers"].as_array().unwrap();
                assert_eq!(
                    covers,
                    &vec![
                        json!(local_cover),
                        json!("https://img.example/cover1.jpg"),
                        json!("https://img.example/cover2.jpg"),
                    ],
                    "{nc}"
                );

                let fol = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("following".into()),
                        Query(HomeQuery::default()),
                    )
                    .await,
                )
                .await;
                assert_eq!(
                    fol["items"].as_array().unwrap().len(),
                    1,
                    "MusicPlaylist excluded from items: {fol}"
                );
                assert_eq!(fol["items"][0]["title"], "Followed Song", "{fol}");
                assert_eq!(fol["collections"][0]["id"], col_fol, "{fol}");
                assert_eq!(fol["collections"][0]["reason"], "shared by Alice", "{fol}");
                assert_eq!(
                    fol["collections"][0]["covers"].as_array().unwrap().len(),
                    3,
                    "{fol}"
                );

                // Unfollowing Alice locally hides her collection immediately even if Nexus still lists it.
                super::super::data::change(&p, |l| {
                    l.following.insert(
                        ALICE.into(),
                        super::super::data::FollowEntry {
                            on: false,
                            at: pm_pubky::ids::now_micros() / 1_000_000,
                        },
                    );
                })
                .unwrap();
                let fol_after_unfollow = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("following".into()),
                        Query(HomeQuery::default()),
                    )
                    .await,
                )
                .await;
                assert!(
                    fol_after_unfollow["collections"].as_array().unwrap().is_empty(),
                    "locally unfollowed author's collections are excluded: {fol_after_unfollow}"
                );
            })
            .await;

        srv_task.abort();
        p.close();
    }

    #[tokio::test]
    async fn phone_tag_page_keeps_shared_collections_and_resolves_authors() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";
        let col_id = pm_pubky::ids::timestamp_id(1_700_000_000_200_000);
        let col_id_c = col_id.clone();
        let fail_nexus = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let fail_flag = fail_nexus.clone();

        let srv = Router::new()
            .route(
                "/v1/search",
                get(move || {
                    let col_id = col_id_c.clone();
                    async move {
                        Json(json!({
                            "items": [
                                {
                                    "id": "col-1",
                                    "uri": format!("pubky://{ALICE}/pub/social/v1/posts/{col_id}"),
                                    "status": "ok",
                                    "type": "MusicPlaylist",
                                    "name": "Ambient Mix"
                                },
                                {
                                    "id": "trk-1",
                                    "uri": "https://tidal.com/browse/track/99",
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Drift",
                                    "isrc": "USRC17607839"
                                }
                            ],
                            "facets": { "tags": [{ "label": "ambient", "count": 2 }] },
                            "total": 2
                        }))
                    }
                }),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(move |Json(_): Json<Value>| {
                    let fail_flag = fail_flag.clone();
                    async move {
                        if fail_flag.load(std::sync::atomic::Ordering::SeqCst) {
                            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": "down" })))
                                .into_response();
                        }
                        Json(json!([{
                            "details": { "id": ALICE, "name": "Alice", "links": [] },
                            "counts": { "followers": 1, "following": 0 }
                        }]))
                        .into_response()
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_task = tokio::spawn(async move { axum::serve(listener, srv).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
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
                clear_cache();
                let v1 = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("ambient".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                let items1 = v1["items"].as_array().unwrap();
                assert_eq!(items1.len(), 2, "{v1}");
                let pl1 = items1.iter().find(|x| x["kind"] == "playlist").unwrap();
                assert_eq!(pl1["title"], "Ambient Mix", "{v1}");
                assert!(
                    pl1["artist"].is_null(),
                    "failed Nexus lookup leaves artist null: {v1}"
                );
                assert_eq!(
                    v1["partial"], true,
                    "failed Nexus author lookup marks tag page partial: {v1}"
                );
                assert_eq!(
                    v1["identity_pending"], false,
                    "failed Nexus author lookup does not poll identity_pending: {v1}"
                );

                fail_nexus.store(false, std::sync::atomic::Ordering::SeqCst);
                let v2 = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("ambient".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                let items2 = v2["items"].as_array().unwrap();
                let pl2 = items2.iter().find(|x| x["kind"] == "playlist").unwrap();
                assert_eq!(pl2["artist"], "Alice", "{v2}");
                assert!(v2["partial"].is_null(), "recovered tag page clears partial: {v2}");
                assert_eq!(v2["identity_pending"], false, "{v2}");
            })
            .await;

        srv_task.abort();
        p.close();
    }

    #[test]
    fn short_key_handles_non_ascii_without_panicking() {
        assert_eq!(short_key("abc"), "abc");
        assert_eq!(short_key("abcdefghij"), "abcdefghij");
        assert_eq!(short_key("abcdefghijklmnop"), "abcd…mnop");
        assert_eq!(short_key("éééééé"), "éééééé");
        assert_eq!(short_key("ééééééééééé"), "éééé…éééé");
        assert_eq!(short_key("aéébcdefghij"), "aééb…ghij");
    }
}
