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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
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
#[derive(Default)]
pub(crate) struct KeptCache {
    gen_no: u64,
    global_gen_seen: u64,
    entries: HashMap<String, (Instant, Value)>,
}

// Transitional global invalidation counter left for callers in files currently held by
// another merge train (`data.rs`); new callers should use `clear_cache_for`.
static GLOBAL_CACHE_GEN: AtomicU64 = AtomicU64::new(0);

pub(crate) fn clear_cache() {
    GLOBAL_CACHE_GEN.fetch_add(1, Ordering::Release);
}

pub(crate) fn clear_cache_for(p: &Phone) {
    let mut cache = p.home_cache.lock().expect("home kept");
    cache.gen_no = cache.gen_no.wrapping_add(1);
    cache.entries.clear();
}

fn cache_get(p: &Phone, key: &str) -> ((u64, u64), Option<Value>) {
    let global = GLOBAL_CACHE_GEN.load(Ordering::Acquire);
    let mut cache = p.home_cache.lock().expect("home kept");
    if cache.global_gen_seen != global {
        cache.entries.clear();
        cache.global_gen_seen = global;
    }
    let hit = cache
        .entries
        .get(key)
        .and_then(|(at, v)| (at.elapsed() < TTL).then(|| v.clone()));
    ((cache.gen_no, global), hit)
}

fn cache_put_if_gen(p: &Phone, key: String, gen_no: (u64, u64), value: Value) {
    let global = GLOBAL_CACHE_GEN.load(Ordering::Acquire);
    let mut cache = p.home_cache.lock().expect("home kept");
    if cache.global_gen_seen != global {
        cache.entries.clear();
        cache.global_gen_seen = global;
    }
    if (cache.gen_no, global) == gen_no {
        cache.entries.insert(key, (Instant::now(), value));
    }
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

fn library_source_meta(s: &super::songs::Song) -> pm_model::SourceMeta {
    pm_model::SourceMeta {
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
    }
}

fn plays_from_of(kind: &str, win: Option<&pm_model::SourceMeta>) -> Value {
    match win {
        Some(w) => {
            let sid = w
                .url
                .as_deref()
                .and_then(super::item::service_item_of_url)
                .map(|(_, k, id)| format!("{k}:{id}"))
                .or_else(|| w.track_id.map(|id| format!("track:{id}")))
                .unwrap_or_default();
            json!({
                "service": w.service,
                "kind": kind,
                "id": sid,
                "label": w.label,
                "url": w.url,
                "mode": w.mode,
            })
        }
        None => Value::Null,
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

    let l_res = super::data::load(p);
    let local_snap = super::song_ids::LocalSnapshot::from_result(&l_res);
    let (card_keys, compat_also_on) = if kind == "track" {
        super::song_ids::card_compat(p, local_snap, c)
    } else {
        let also = c.also_on.iter().map(|a| a.uri.as_str()).collect();
        (
            super::song_ids::keys_for_uri(p, local_snap, &c.uri, Some(c)),
            also,
        )
    };

    let mut local_match: Option<super::songs::Song> = None;
    if kind == "track" {
        let card_rec = card_keys.recording.as_deref();
        let card_uris = [c.uri.clone()];
        let card_strs = card_keys.to_strings();
        for s in p.songs.list() {
            let sk = super::song_ids::keys_for_song(p, &s);
            let song_rec = sk.recording.as_deref();
            let song_uris: Vec<String> = s.canonical.iter().cloned().collect();
            if sk.to_strings().iter().any(|k| {
                card_strs.contains(k)
                    && super::song_ids::keys_can_join(
                        p, local_snap, card_rec, &card_uris, song_rec, &song_uris, k,
                    )
            }) {
                local_match = Some(s);
                break;
            }
        }
    }

    let mut sources: Vec<pm_model::SourceMeta> = Vec::new();
    if let Some(s) = &local_match {
        sources.push(library_source_meta(s));
    }
    for u in std::iter::once(c.uri.as_str()).chain(compat_also_on.iter().copied()) {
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

fn tag_page_empty_note(labels: &[String]) -> String {
    match labels {
        [one] => format!("Nothing is tagged #{one} yet."),
        _ => "Nothing carries all of these tags yet.".into(),
    }
}

fn full_play_order(order: &[String]) -> Vec<String> {
    let mut full = vec!["library".to_string()];
    for o in order {
        if !full.contains(o) {
            full.push(o.clone());
        }
    }
    full
}

#[derive(Clone)]
struct ResolvedCard {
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

/// Build a `DiscoverItem` JSON value from resolved local/streaming sources ordered by `full_order`.
fn build_resolved_card(mut g: ResolvedCard, full_order: &[String], tags: Option<Vec<String>>) -> Value {
    let pos = |svc: &str| full_order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
    g.sources.sort_by_key(|s| (!s.available, pos(&s.service)));
    let win = pm_model::pick_winner(&g.sources, full_order).map(|i| g.sources[i].clone());
    let plays_from = plays_from_of(g.kind, win.as_ref());
    let is_mb_track = |u: &str| {
        matches!(
            pm_model::MusicUri::parse(u.trim()),
            Ok(pm_model::MusicUri::Recording { .. } | pm_model::MusicUri::Isrc { .. })
        )
    };
    let win_url = if win.as_ref().is_some_and(|w| w.service == "library") {
        g.local
            .as_ref()
            .and_then(|s| s.canonical.as_deref())
            .filter(|u| is_mb_track(u))
            .map(str::to_string)
            .or_else(|| g.local.as_ref().map(|s| format!("track:{}", s.id)))
            .unwrap_or_else(|| g.uri.clone())
    } else {
        win.as_ref()
            .and_then(|w| w.url.clone())
            .unwrap_or_else(|| g.uri.clone())
    };
    let playable = win
        .as_ref()
        .filter(|w| w.service != "library")
        .and_then(|w| w.stream_uri.clone());
    let mut item = json!({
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
    });
    if let Some(s) = g.local {
        item["in_library"] = json!({ "id": s.id });
    }
    if let Some(tags) = tags {
        item["tags"] = json!(tags);
    }
    item
}

/// Merge tag page cards strictly by exact non-chaining identity (`mb:` / `isrc:` / exact URL),
/// never by title and artist, and pick presentation fields from the winning source in `order`.
fn merge_tag_cards(
    p: &Arc<Phone>,
    l: &data::Local,
    cards: &[Card],
    order: &[String],
    active: ActiveSources,
) -> (Vec<Value>, Vec<String>) {
    let mut grouper: pm_pubky::song_identity::IdentityGrouper<ResolvedCard> =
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
        let keys = if kind == "track" {
            super::song_ids::card_compat(p, super::song_ids::LocalSnapshot::Ready(l), c).0
        } else {
            super::song_ids::keys_for_uri(p, super::song_ids::LocalSnapshot::Ready(l), &c.uri, Some(c))
        };
        let also_on: Vec<Value> = c
            .also_on
            .iter()
            .map(|a| json!({ "uri": a.uri, "site": a.site, "label": a.site.clone().unwrap_or_else(|| "Link".into()) }))
            .collect();
        let row = ResolvedCard {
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

    let full_order = full_play_order(order);
    let mut out = Vec::new();
    for g in grouper.finish() {
        let mut tags: Vec<String> = Vec::new();
        for t in l.tags.values() {
            if g.entry_uris.iter().any(|eu| norm_uri(eu) == norm_uri(&t.uri)) {
                if let Ok(lbl) = pm_pubky::tags_util::normal_label(&t.label) {
                    if !tags.contains(&lbl) {
                        tags.push(lbl);
                    }
                }
            }
        }
        tags.sort();
        out.push(build_resolved_card(g, &full_order, Some(tags)));
    }
    (out, sched_uris)
}

#[derive(Default)]
struct OwnTagGroup {
    tags: Vec<(String, i64)>,
    extra_uris: Vec<String>,
}

impl OwnTagGroup {
    fn record(&mut self, label: &str, created_at: i64) {
        let Ok(lbl) = pm_pubky::tags_util::normal_label(label) else {
            return;
        };
        if let Some(prev) = self.tags.iter_mut().find(|(l, _)| l == &lbl) {
            prev.1 = prev.1.max(created_at);
        } else {
            self.tags.push((lbl, created_at));
        }
    }

    fn sort_and_match(&self, labels: &[String]) -> Option<(i64, Vec<String>)> {
        if !labels.iter().all(|w| self.tags.iter().any(|(l, _)| l == w)) {
            return None;
        }
        let last_at = self
            .tags
            .iter()
            .filter(|(l, _)| labels.contains(l))
            .map(|(_, at)| *at)
            .max()
            .unwrap_or(0);
        let mut sorted: Vec<String> = self.tags.iter().map(|(l, _)| l.clone()).collect();
        sorted.sort();
        Some((last_at, sorted))
    }
}

fn classify_non_library_tag_uri(
    p: &Phone,
    l: &data::Local,
    raw: &str,
) -> Option<(&'static str, Option<String>, String)> {
    let trimmed = raw.trim();
    if let Some((_author, id)) = pm_pubky::schemas::post_key_and_id(trimmed) {
        let post_u = pm_pubky::schemas::post_uri(trimmed)?;
        if l.not_collection_posts.contains(&post_u) || l.priv_not_collections.contains_key(&id) {
            return None;
        }
        if data::own_post_id(p, &post_u)
            .is_some_and(|pid| l.playlists.get(&pid).is_none_or(|c| c.visibility != "public"))
        {
            return None;
        }
        return Some(("playlist", None, post_u));
    }
    if let Ok(mu) = pm_model::MusicUri::parse(trimmed) {
        let url = mu.to_url();
        return match mu {
            pm_model::MusicUri::Recording { .. } | pm_model::MusicUri::Isrc { .. } => {
                Some(("track", None, url))
            }
            pm_model::MusicUri::Release { .. } | pm_model::MusicUri::ReleaseGroup { .. } => {
                Some(("album", None, url))
            }
            pm_model::MusicUri::Artist { .. } => Some(("artist", None, url)),
            pm_model::MusicUri::Service(link) => {
                let kind = match link.kind {
                    pm_model::ServiceLinkKind::Track => "track",
                    pm_model::ServiceLinkKind::Album => "album",
                    pm_model::ServiceLinkKind::Artist => "artist",
                    pm_model::ServiceLinkKind::Unknown => return None,
                };
                let site = pm_sources::pages::site_of(&url).unwrap_or_else(|| "Another service".into());
                Some((kind, Some(site), url))
            }
        };
    }
    let (svc, kind, _) = super::item::service_item_for_phone_url(p, trimmed)?;
    if !matches!(kind, "track" | "album" | "artist") {
        return None;
    }
    Some((
        kind,
        Some(super::item::label(svc).to_string()),
        pm_pubky::smart_rules::norm_url(trimmed),
    ))
}

fn non_library_identity_key(p: &Phone, l: &data::Local, kind: &str, norm_url: &str) -> String {
    if kind == "track" {
        let cached = p.isrc_cache.entry(norm_url);
        let parsed = pm_model::MusicUri::parse(norm_url).ok();
        if let Some(mbid) = norm_url
            .strip_prefix("https://musicbrainz.org/recording/")
            .map(|s| s.trim_end_matches('/').to_ascii_lowercase())
            .filter(|s| pm_model::Mbid::parse(s).is_ok())
            .or_else(|| {
                parsed
                    .as_ref()
                    .and_then(|m| m.mbid().map(|id| id.to_string().to_lowercase()))
            })
            .or_else(|| {
                cached
                    .as_ref()
                    .filter(|e| !e.ambiguous)
                    .and_then(|e| e.mbid.clone())
            })
        {
            return format!("mbid:{mbid}");
        }
        if let Some(isrc) = norm_url
            .strip_prefix("https://musicbrainz.org/isrc/")
            .and_then(|i| pm_pubky::song_identity::validated_isrc(i.trim_end_matches('/')))
            .or_else(|| match parsed {
                Some(pm_model::MusicUri::Isrc { isrc }) => Some(isrc.to_string()),
                _ => None,
            })
            .or_else(|| cached.and_then(|e| e.isrc))
        {
            if !p
                .isrc_cache
                .is_ambiguous_isrc_in(super::song_ids::LocalSnapshot::Ready(l), &isrc)
            {
                return format!("isrc:{isrc}");
            }
        }
    }
    format!("url:{norm_url}")
}

fn item_match_urls(p: &Phone, l: &data::Local, it: &Value) -> HashSet<String> {
    let mut urls = HashSet::new();
    let mut cache_uris: Vec<&str> = Vec::new();
    let mut push = |raw: &str| {
        let n = norm_uri(raw);
        if !n.is_empty() {
            urls.insert(n);
        }
    };
    if let Some(u) = it["uri"].as_str() {
        push(u);
        cache_uris.push(u);
    }
    if let Some(u) = it["page"].as_str() {
        push(u);
    }
    if let Some(arr) = it["entry_uris"].as_array() {
        for u in arr.iter().filter_map(Value::as_str) {
            push(u);
            cache_uris.push(u);
        }
    }
    if let Some(arr) = it["also_on"].as_array() {
        for u in arr.iter().filter_map(|v| v["uri"].as_str()) {
            push(u);
        }
    }
    for u in cache_uris {
        if let Some(entry) = p.isrc_cache.entry(u) {
            if !entry.ambiguous {
                if let Some(mbid) = entry.mbid {
                    push(&format!("https://musicbrainz.org/recording/{mbid}"));
                }
            }
            if let Some(isrc) = entry.isrc {
                if !p
                    .isrc_cache
                    .is_ambiguous_isrc_in(super::song_ids::LocalSnapshot::Ready(l), &isrc)
                {
                    push(&format!("https://musicbrainz.org/isrc/{isrc}"));
                }
            }
        }
    }
    urls
}

fn merge_own_into_pinakes(dst: &mut Value, src: Value, full_order: &[String]) {
    if let Some(src_tags) = src["tags"].as_array() {
        let mut tags: Vec<String> = dst["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect();
        for lbl in src_tags.iter().filter_map(Value::as_str) {
            if !tags.iter().any(|t| t == lbl) {
                tags.push(lbl.to_string());
            }
        }
        tags.sort();
        dst["tags"] = json!(tags);
    }
    if let Some(src_eus) = src["entry_uris"].as_array() {
        let mut eus: Vec<String> = dst["entry_uris"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect();
        for u in src_eus.iter().filter_map(Value::as_str) {
            if !u.is_empty() && !eus.iter().any(|e| norm_uri(e) == norm_uri(u)) {
                eus.push(u.to_string());
            }
        }
        dst["entry_uris"] = json!(eus);
    }
    for field in ["title", "artist", "album", "album_id", "image", "site"] {
        if dst[field].is_null() && !src[field].is_null() {
            dst[field] = src[field].clone();
        }
    }
    if dst["in_library"].is_null() && !src["in_library"].is_null() {
        dst["in_library"] = src["in_library"].clone();
    }
    if let Ok(mut dst_srcs) = serde_json::from_value::<Vec<pm_model::SourceMeta>>(dst["sources"].clone()) {
        if let Ok(src_srcs) = serde_json::from_value::<Vec<pm_model::SourceMeta>>(src["sources"].clone()) {
            let mut changed = false;
            for s in src_srcs {
                if !dst_srcs
                    .iter()
                    .any(|x| x.service == s.service && x.url == s.url && x.track_id == s.track_id)
                {
                    dst_srcs.push(s);
                    changed = true;
                }
            }
            if changed {
                let pos = |svc: &str| full_order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
                dst_srcs.sort_by_key(|s| (!s.available, pos(&s.service)));
                let win = pm_model::pick_winner(&dst_srcs, full_order).map(|i| &dst_srcs[i]);
                let kind = dst["kind"].as_str().unwrap_or("track");
                dst["plays_from"] = plays_from_of(kind, win);
                dst["playable"] = win
                    .filter(|w| w.service != "library")
                    .and_then(|w| w.stream_uri.clone())
                    .map(Value::from)
                    .unwrap_or(Value::Null);
                dst["sources"] = json!(dst_srcs);
            }
        }
    }
}

struct OwnTagEntry {
    sort_key: (i64, String),
    track_id: Option<i64>,
    match_urls: HashSet<String>,
    item: Value,
}

fn own_tagged_entries(
    p: &Phone,
    l: &data::Local,
    wanted_labels: &[String],
    order: &[String],
    active: ActiveSources,
) -> Vec<OwnTagEntry> {
    if wanted_labels.is_empty() {
        return Vec::new();
    }
    let all_songs = p.songs.list();
    let full_order = full_play_order(order);
    let pos = |svc: &str| full_order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
    let local_snap = super::song_ids::LocalSnapshot::Ready(l);

    let mut by_song: HashMap<i64, (super::songs::Song, OwnTagGroup)> = HashMap::new();
    let mut by_uri: HashMap<String, (&'static str, Option<String>, OwnTagGroup)> = HashMap::new();

    for t in l.tags.values() {
        let trimmed = t.uri.trim();
        let matched_song = trimmed
            .strip_prefix("track:")
            .and_then(|id| id.parse::<i64>().ok())
            .and_then(|id| all_songs.iter().find(|s| s.id == id))
            .or_else(|| {
                let nt = norm_uri(trimmed);
                all_songs
                    .iter()
                    .find(|s| s.canonical.as_deref().is_some_and(|c| norm_uri(c) == nt))
            })
            .or_else(|| {
                all_songs
                    .iter()
                    .find(|s| super::song_ids::local_song_matches_uri(p, local_snap, s, trimmed))
            });
        if let Some(s) = matched_song {
            let ent = by_song
                .entry(s.id)
                .or_insert_with(|| (s.clone(), OwnTagGroup::default()));
            ent.1.record(&t.label, t.created_at);
            if !trimmed.is_empty() && !trimmed.starts_with("track:") {
                let norm = norm_uri(trimmed);
                if !ent.1.extra_uris.iter().any(|u| norm_uri(u) == norm) {
                    ent.1.extra_uris.push(trimmed.to_string());
                }
            }
        } else if let Some((kind, site, norm_url)) = classify_non_library_tag_uri(p, l, trimmed) {
            let ent = by_uri
                .entry(norm_url)
                .or_insert_with(|| (kind, site, OwnTagGroup::default()));
            ent.2.record(&t.label, t.created_at);
        }
    }

    let mut by_identity: HashMap<String, (String, &'static str, Option<String>, OwnTagGroup)> =
        HashMap::new();
    for (norm_url, (kind, site, grp)) in by_uri {
        let id_key = non_library_identity_key(p, l, kind, &norm_url);
        match by_identity.entry(id_key) {
            std::collections::hash_map::Entry::Vacant(v) => {
                v.insert((norm_url, kind, site, grp));
            }
            std::collections::hash_map::Entry::Occupied(mut o) => {
                let cur = o.get_mut();
                let new_max = grp.tags.iter().map(|(_, at)| *at).max().unwrap_or(0);
                let old_max = cur.3.tags.iter().map(|(_, at)| *at).max().unwrap_or(0);
                if new_max > old_max {
                    let prev_url = std::mem::replace(&mut cur.0, norm_url);
                    cur.1 = kind;
                    if site.is_some() {
                        cur.2 = site;
                    }
                    if !cur.3.extra_uris.contains(&prev_url) {
                        cur.3.extra_uris.push(prev_url);
                    }
                } else if !cur.3.extra_uris.contains(&norm_url) {
                    cur.3.extra_uris.push(norm_url);
                }
                for (lbl, at) in grp.tags {
                    cur.3.record(&lbl, at);
                }
                for u in grp.extra_uris {
                    if !cur.3.extra_uris.contains(&u) {
                        cur.3.extra_uris.push(u);
                    }
                }
            }
        }
    }

    let mut out = Vec::new();
    for (sid, (s, grp)) in by_song {
        let Some((last_at, tags)) = grp.sort_and_match(wanted_labels) else {
            continue;
        };
        let mut entry_uris: Vec<String> = Vec::new();
        if let Some(c) = &s.canonical {
            entry_uris.push(c.clone());
        }
        for u in grp.extra_uris {
            if !entry_uris.iter().any(|e| norm_uri(e) == norm_uri(&u)) {
                entry_uris.push(u);
            }
        }
        let resolved = super::song_ids::resolve_song_cached(
            p,
            local_snap,
            &super::song_ids::SongIdentity {
                uris: entry_uris.clone(),
                ..Default::default()
            },
            &full_order,
            active,
        );
        let mut sources = vec![library_source_meta(&s)];
        for rs in resolved.sources {
            if !sources
                .iter()
                .any(|x| x.service == rs.service && x.url == rs.url && x.track_id == rs.track_id)
            {
                sources.push(rs);
            }
        }
        sources.sort_by_key(|src| (!src.available, pos(&src.service)));
        let win = pm_model::pick_winner(&sources, &full_order).map(|i| &sources[i]);
        let page_url = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
        let image = s
            .cover
            .as_ref()
            .and_then(|_| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
            .or(resolved.meta.image);
        let album_id = s
            .album_id()
            .map(|a| format!("lib-{a}"))
            .or(resolved.meta.album_id);
        let item = json!({
            "uri": page_url,
            "page": page_url,
            "title": s.title,
            "artist": (!s.artists.is_empty()).then(|| s.artists.join(", ")).or(resolved.meta.artist),
            "album": s.album.clone().or(resolved.meta.album),
            "album_id": album_id,
            "description": Value::Null,
            "image": image,
            "kind": "track",
            "site": "This phone",
            "in_library": { "id": s.id },
            "playable": Value::Null,
            "plays_from": plays_from_of("track", win),
            "sources": sources,
            "entry_uris": entry_uris,
            "also_on": [],
            "tags": tags,
        });
        let match_urls = item_match_urls(p, l, &item);
        out.push(OwnTagEntry {
            sort_key: (last_at, format!("0:{sid:020}")),
            track_id: Some(sid),
            match_urls,
            item,
        });
    }

    for (_, (norm_url, kind, site, grp)) in by_identity {
        let Some((last_at, tags)) = grp.sort_and_match(wanted_labels) else {
            continue;
        };
        let mut entry_uris = vec![norm_url.clone()];
        for u in grp.extra_uris {
            if !entry_uris.iter().any(|e| norm_uri(e) == norm_uri(&u)) {
                entry_uris.push(u);
            }
        }
        let item = if kind == "track" {
            let resolved = super::song_ids::resolve_song_cached(
                p,
                local_snap,
                &super::song_ids::SongIdentity {
                    uris: entry_uris.clone(),
                    ..Default::default()
                },
                &full_order,
                active,
            );
            let mut sources = resolved.sources;
            sources.sort_by_key(|src| (!src.available, pos(&src.service)));
            let win = pm_model::pick_winner(&sources, &full_order).map(|i| &sources[i]);
            let win_url = win
                .and_then(|w| w.url.clone())
                .unwrap_or_else(|| norm_url.clone());
            let playable = win
                .filter(|w| w.service != "library")
                .and_then(|w| w.stream_uri.clone());
            let title = win.and_then(|w| w.title.clone()).or(resolved.meta.title);
            let artist = win.and_then(|w| w.artist.clone()).or(resolved.meta.artist);
            let album = win.and_then(|w| w.album.clone()).or(resolved.meta.album);
            let album_id = win.and_then(|w| w.album_id.clone()).or(resolved.meta.album_id);
            let image = win.and_then(|w| w.image.clone()).or(resolved.meta.image);
            let site_out = win.map(|w| w.name.clone()).or(resolved.fallback_site).or(site);
            json!({
                "uri": win_url,
                "page": win_url,
                "title": title,
                "artist": artist,
                "album": album,
                "album_id": album_id,
                "description": Value::Null,
                "image": image,
                "kind": kind,
                "site": site_out,
                "playable": playable,
                "plays_from": plays_from_of(kind, win),
                "sources": sources,
                "entry_uris": entry_uris,
                "also_on": [],
                "tags": tags,
            })
        } else {
            let mut title: Option<String> = None;
            let mut artist: Option<String> = None;
            let mut description: Option<String> = None;
            let mut image: Option<String> = None;
            if kind == "playlist" {
                if let Some(pid) = data::own_post_id(p, &norm_url) {
                    if let Some(col) = l.playlists.get(&pid) {
                        title = Some(col.playlist.name.clone());
                        description = col.playlist.description.clone();
                    }
                }
            }
            for u in &entry_uris {
                if let Some(nc) = p
                    .names
                    .get(&super::describe::cache_key(u))
                    .or_else(|| p.names.get(u))
                {
                    if title.is_none() && !nc.title.trim().is_empty() {
                        title = Some(nc.title);
                    }
                    if artist.is_none() {
                        artist = nc.artist;
                    }
                    if image.is_none() {
                        image = nc.image;
                    }
                }
            }
            let mut sources: Vec<pm_model::SourceMeta> = Vec::new();
            if let Some((svc, skind, _sid)) = super::item::service_item_for_phone_url(p, &norm_url) {
                if skind == kind {
                    let on = active.has(svc);
                    let svc_name = super::item::label(svc);
                    sources.push(pm_model::SourceMeta {
                        service: svc.into(),
                        name: svc_name.into(),
                        url: Some(norm_url.clone()),
                        label: if on {
                            svc_name.into()
                        } else {
                            format!("{svc_name} · not connected")
                        },
                        mode: if on { "full" } else { "none" }.into(),
                        available: on,
                        stream_uri: None,
                        track_id: None,
                        title: title.clone(),
                        artist: artist.clone(),
                        album: None,
                        album_id: None,
                        image: image.clone(),
                        duration_ms: None,
                        year: None,
                    });
                }
            }
            let win = pm_model::pick_winner(&sources, &full_order).map(|i| &sources[i]);
            let sid_str = super::item::service_item_of_url(&norm_url)
                .map(|(_, k, id)| format!("{k}:{id}"))
                .unwrap_or_default();
            let plays_from = win.map(|w| {
                json!({
                    "service": w.service,
                    "kind": kind,
                    "id": sid_str,
                    "label": w.label,
                    "url": w.url,
                    "mode": w.mode,
                })
            });
            json!({
                "uri": norm_url,
                "page": norm_url,
                "title": title,
                "artist": artist,
                "album": Value::Null,
                "album_id": Value::Null,
                "description": description,
                "image": image,
                "kind": kind,
                "site": site,
                "playable": Value::Null,
                "plays_from": plays_from,
                "sources": sources,
                "entry_uris": entry_uris,
                "also_on": [],
                "tags": tags,
            })
        };
        let match_urls = item_match_urls(p, l, &item);
        out.push(OwnTagEntry {
            sort_key: (last_at, format!("1:{norm_url}")),
            track_id: None,
            match_urls,
            item,
        });
    }
    out.sort_by(|a, b| {
        b.sort_key
            .0
            .cmp(&a.sort_key.0)
            .then_with(|| a.sort_key.1.cmp(&b.sort_key.1))
    });
    out
}

fn pinakes_matches_own(p: &Phone, l: &data::Local, own: &OwnTagEntry, pin_item: &Value) -> bool {
    if let Some(tid) = own.track_id {
        if pin_item["sources"]
            .as_array()
            .is_some_and(|srcs| srcs.iter().any(|s| s["track_id"].as_i64() == Some(tid)))
        {
            return true;
        }
    }
    let pin_urls = item_match_urls(p, l, pin_item);
    own.match_urls.iter().any(|u| pin_urls.contains(u))
}

async fn resolve_playlist_authors_in_items(out: &mut [Value], disc: Option<&pm_pubky::Discovery>) -> bool {
    let mut author_ids: Vec<String> = out
        .iter()
        .filter(|it| it["kind"] == "playlist" && it["artist"].is_null())
        .filter_map(|it| it["uri"].as_str().and_then(pm_pubky::schemas::post_key_and_id))
        .map(|(author, _)| author)
        .collect();
    author_ids.sort();
    author_ids.dedup();
    if author_ids.is_empty() {
        return false;
    }
    let Some(d) = disc else {
        return true;
    };
    match tokio::time::timeout(Duration::from_secs(3), d.nexus().users_by_ids(&author_ids, None)).await {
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
            for it in out {
                if it["kind"] == "playlist" && it["artist"].is_null() {
                    if let Some((author, _)) = it["uri"].as_str().and_then(pm_pubky::schemas::post_key_and_id)
                    {
                        let shown = by_id.get(&author).cloned().unwrap_or_else(|| short_key(&author));
                        it["artist"] = json!(shown);
                    }
                }
            }
            false
        }
        _ => true,
    }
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

use super::song_ids::norm_uri;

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

fn card_matches_phone_song(p: &Phone, c: &Card, uris: &HashSet<String>) -> Option<Value> {
    let kind = kind_of(c)?;
    let matched = if kind == "track" {
        let l_res = super::data::load(p);
        let local_snap = super::song_ids::LocalSnapshot::from_result(&l_res);
        let (card_keys, compat_also_on) = super::song_ids::card_compat(p, local_snap, c);
        super::song_ids::card_local_match_urls(c, &card_keys, &compat_also_on)
            .into_iter()
            .any(|u| uris.contains(&norm_uri(u)))
    } else {
        uris.contains(&norm_uri(&c.uri)) || c.also_on.iter().any(|a| uris.contains(&norm_uri(&a.uri)))
    };
    if !matched {
        return None;
    }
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

/// Resolve a Pinakes card in `Yours on Pubky` against phone-local tracks and active services.
fn yours_item_of(
    p: &Phone,
    c: &Card,
    order: &[String],
    active: ActiveSources,
    owned_uris: &HashSet<String>,
) -> Option<Value> {
    let kind = kind_of(c)?;
    let img = c
        .image
        .as_deref()
        .filter(|u| u.starts_with("https://"))
        .map(str::to_string);
    if kind == "playlist" {
        return Some(json!({
            "uri": c.uri,
            "page": c.uri,
            "title": c.name,
            "artist": c.artist_hint(),
            "description": c.description,
            "image": img,
            "kind": kind,
            "site": c.site,
            "pinakes_id": c.id,
            "also_on": [],
        }));
    }
    let (sources, local) = card_sources(p, c, kind, order, active);
    if sources.iter().any(|s| s.available) {
        let l_res = super::data::load(p);
        let local_snap = super::song_ids::LocalSnapshot::from_result(&l_res);
        let compat_also_on: Vec<&str> = if kind == "track" {
            super::song_ids::card_compat(p, local_snap, c).1
        } else {
            c.also_on.iter().map(|a| a.uri.as_str()).collect()
        };
        let mut entry_uris = vec![c.uri.clone()];
        for u in compat_also_on {
            if !u.is_empty() && !entry_uris.iter().any(|eu| norm_uri(eu) == norm_uri(u)) {
                entry_uris.push(u.to_string());
            }
        }
        let full_order = full_play_order(order);
        return Some(build_resolved_card(
            ResolvedCard {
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
                entry_uris,
                sources,
                also_on: Vec::new(),
                local,
            },
            &full_order,
            None,
        ));
    }
    card_matches_phone_song(p, c, owned_uris)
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
    local_follow: &HashMap<String, bool>,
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
            if skip_author == Some(user.as_str())
                || local_follow.get(&user).copied() == Some(false)
                || !seen.insert((user.clone(), id.clone()))
            {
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
    if name == "tag" {
        let raw_labels = q.labels.unwrap_or_default();
        let mut wanted_labels: Vec<String> = Vec::new();
        for part in raw_labels.split(',') {
            if let Ok(lbl) = pm_pubky::tags_util::normal_label(part) {
                if !wanted_labels.contains(&lbl) {
                    wanted_labels.push(lbl);
                }
            }
        }
        if wanted_labels.is_empty() {
            return Json(json!({ "section": "tag", "items": [], "tags": [], "note": "No tag given." }))
                .into_response();
        }
        let labels_param = wanted_labels.join(",");
        let key = format!(
            "tag|{labels_param}|{limit}|{}|{}|{}|{mem_base}",
            active.cache_key(),
            order.join(","),
            me.as_deref().unwrap_or("")
        );
        let (cache_gen, cached) = cache_get(&p, &key);
        if let Some(v) = cached {
            return Json(v).into_response();
        }
        let local_res = data::load(&p);
        let local_failed = local_res.is_err();
        let local_data = local_res.unwrap_or_default();
        let own = if local_failed {
            Vec::new()
        } else {
            own_tagged_entries(&p, &local_data, &wanted_labels, &order, active)
        };
        let pinakes_res = match client(&p) {
            Some(c) => {
                let query = SearchQuery {
                    tags: Some(labels_param),
                    match_: Some("all".into()),
                    facet: Some("tags".into()),
                    collapse: Some("group".into()),
                    limit: Some(limit * 3),
                    ..Default::default()
                };
                c.search(&query).await.map_err(|e| e.to_string())
            }
            None => Err("Pinakes can't be reached from this phone".to_string()),
        };

        let (tags, mut pinakes_items, mut sched_uris, pinakes_err, pinakes_had_raw) = match pinakes_res {
            Ok(page) => {
                let tags: Vec<(String, i64)> = page
                    .facets
                    .as_ref()
                    .map(|f| f.tags.iter().map(|t| (t.label.clone(), t.count)).collect())
                    .unwrap_or_default();
                let had_raw = !page.items.is_empty();
                let (pin_items, sched) = merge_tag_cards(&p, &local_data, &page.items, &order, active);
                (tags, pin_items, sched, None, had_raw)
            }
            Err(e) => (Vec::new(), Vec::new(), Vec::new(), Some(e), false),
        };

        if own.is_empty() {
            if let Some(e) = pinakes_err {
                return Json(json!({ "section": "tag", "items": [], "tags": [], "error": e }))
                    .into_response();
            }
        }

        let full_order = full_play_order(&order);
        let mut items = Vec::new();
        for o in own {
            if let Some(pos) = pinakes_items
                .iter()
                .position(|pit| pinakes_matches_own(&p, &local_data, &o, pit))
            {
                let mut merged_pin = pinakes_items.remove(pos);
                merge_own_into_pinakes(&mut merged_pin, o.item, &full_order);
                items.push(merged_pin);
            } else {
                items.push(o.item);
            }
        }
        items.extend(pinakes_items);
        items.truncate(limit);

        let author_failed = resolve_playlist_authors_in_items(&mut items, disc.as_deref()).await;
        for it in &items {
            if it["kind"] != "track" {
                continue;
            }
            for u in it["entry_uris"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if u.starts_with("http") && !sched_uris.iter().any(|x| x == u) {
                    sched_uris.push(u.to_string());
                }
            }
        }
        let mut identity_pending = super::song_ids::schedule_links(&p, sched_uris, pinakes_err.is_none());
        if super::song_ids::schedule_song_probes(&p, p.songs.list()) {
            identity_pending = true;
        }
        let note = if items.is_empty() {
            if !pinakes_had_raw {
                Some(tag_page_empty_note(&wanted_labels))
            } else {
                Some("None of these play on your connected services here.".into())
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
        if author_failed || local_failed || pinakes_err.is_some() {
            v["partial"] = json!(true);
        }
        if !identity_pending && !v["partial"].as_bool().unwrap_or(false) {
            cache_put_if_gen(&p, key, cache_gen, v.clone());
        }
        return Json(v).into_response();
    }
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
    let (cache_gen, cached) = if cache_ok {
        cache_get(&p, &key)
    } else {
        ((0, 0), None)
    };
    if let Some(v) = cached {
        return Json(v).into_response();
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
        let empty_follow = HashMap::new();
        let (raw, stream_partial) =
            match music_collections(d, None, me.as_deref(), &empty_follow, limit).await {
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
            cache_put_if_gen(&p, key, cache_gen, v.clone());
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
                        let also: Vec<(&str, bool)> = c
                            .also_on
                            .iter()
                            .map(|a| (a.uri.as_str(), a.derived.unwrap_or(false)))
                            .collect();
                        let feed_url = pm_sources::podcasts::feed_url_from_card(&c.uri, &also);
                        let url = feed_url.as_deref().unwrap_or(c.uri.as_str());
                        json!({
                            "uri": url,
                            "page": url,
                            "feed_url": feed_url,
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
        if cache_ok && v["items"].as_array().is_some_and(|a| !a.is_empty()) {
            cache_put_if_gen(&p, key, cache_gen, v.clone());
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
                Some(d) => {
                    match music_collections(d, me.as_deref(), me.as_deref(), &local_follow, limit).await {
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
                    }
                }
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
                let mut items: Vec<Value> = page
                    .items
                    .iter()
                    .filter(|c| c.is_ok())
                    .filter(|c| {
                        !(dedup && kind_of(c) == Some("track") && is_known_song(c, &owned_uris, &owned_pairs))
                    })
                    .filter_map(|c| {
                        if name == "yours" {
                            yours_item_of(&p, c, &order, active, &owned_uris)
                        } else {
                            item_of(c, &order, active)
                        }
                    })
                    .take(limit)
                    .collect();
                let partial = if name == "yours" {
                    resolve_playlist_authors_in_items(&mut items, disc.as_deref()).await
                } else {
                    false
                };
                let mut out = json!({"section": name, "items": items});
                if partial {
                    out["partial"] = json!(true);
                }
                out
            }
        },
        // (said, and not kept: it is asked again next time)
        Err(e) => return Json(json!({"section": name, "items": [], "error": e.to_string()})).into_response(),
    };
    if cache_ok {
        cache_put_if_gen(&p, key, cache_gen, v.clone());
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
                clear_cache_for(&p);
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
                clear_cache_for(&p);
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

    #[tokio::test]
    async fn phone_tag_page_puts_own_tagged_songs_first_invalidates_cache_and_formats_empty_note() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        const LOCAL_REC: &str = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";
        const STREAM_URL: &str = "https://tidal.com/browse/track/501";
        const STREAM_ALT: &str = "https://open.qobuz.com/track/601";
        const ISRC_MIX: &str = "USRC17609999";

        let pin_down = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let pin_include_stream = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let pin_down_c = pin_down.clone();
        let pin_stream_c = pin_include_stream.clone();

        let srv = Router::new()
            .route(
                "/v1/search",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let pin_down = pin_down_c.clone();
                    let pin_stream = pin_stream_c.clone();
                    async move {
                        if pin_down.load(std::sync::atomic::Ordering::SeqCst) {
                            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": "down" })))
                                .into_response();
                        }
                        let tags_q = q.get("tags").map(String::as_str).unwrap_or("");
                        if tags_q.contains("empty") {
                            return Json(json!({ "items": [], "facets": { "tags": [] }, "total": 0 }))
                                .into_response();
                        }
                        let mut items = vec![json!({
                            "id": "pin-other",
                            "uri": "https://tidal.com/browse/track/900",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Pinakes Other",
                            "artist": "Remote Artist"
                        })];
                        if pin_stream.load(std::sync::atomic::Ordering::SeqCst) {
                            items.push(json!({
                                "id": "pin-stream",
                                "uri": STREAM_URL,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Stream Song",
                                "artist": "Stream Artist",
                                "isrc": ISRC_MIX,
                                "also_on": [{ "uri": STREAM_ALT }]
                            }));
                        }
                        Json(json!({
                            "items": items,
                            "facets": { "tags": [{ "label": "ambient", "count": 4 }] },
                            "total": items.len()
                        }))
                        .into_response()
                    }
                }),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(|Json(body): Json<Value>| async move {
                    let ids = body["user_ids"].as_array().cloned().unwrap_or_default();
                    let out: Vec<Value> = ids
                        .into_iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .map(|id| {
                            json!({
                                "details": { "id": id, "name": "Owner Name", "links": [] },
                                "counts": { "followers": 0, "following": 0 }
                            })
                        })
                        .collect();
                    Json(json!(out))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_task = tokio::spawn(async move { axum::serve(listener, srv).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![super::super::songs::Song {
                id: 11,
                file: "local.flac".into(),
                title: "Phone Song".into(),
                artists: vec!["Phone Artist".into()],
                album: Some("Phone Album".into()),
                album_artist: None,
                year: Some(2024),
                track_no: None,
                disc_no: None,
                duration_ms: Some(195_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 100,
                cover: None,
                canonical: Some(LOCAL_REC.into()),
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
        let q_app = pm_sources::qobuz::App {
            id: "app1".into(),
            secret: "sec1".into(),
            private_key: None,
            from: "test".into(),
            bundle_url: None,
        };
        p.store
            .put(
                pm_sources::qobuz::APP_KEY,
                Some(&serde_json::to_string(&q_app).unwrap()),
            )
            .unwrap();
        let q_state = pm_sources::qobuz::ModeState {
            enabled: true,
            quality: "max".into(),
            session: Some(pm_sources::qobuz::Session {
                token: "qtok".into(),
                user_id: Some("99".into()),
                ..Default::default()
            }),
            health: None,
        };
        p.store
            .put(
                pm_sources::qobuz::STATE_KEY,
                Some(&serde_json::to_string(&q_state).unwrap()),
            )
            .unwrap();
        super::super::item::keep_service_track(
            "tidal",
            "501",
            super::super::item::SvcTrackMeta {
                title: "Stream Song".into(),
                artist: Some("Stream Artist".into()),
                album: Some("Stream Album".into()),
                album_id: None,
                image: None,
                duration_ms: Some(210_000),
            },
        );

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
                clear_cache_for(&p);
                // Single-tag empty note vs multi-tag empty note
                let empty_one = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("emptyone".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                assert_eq!(
                    empty_one["note"], "Nothing is tagged #emptyone yet.",
                    "{empty_one}"
                );
                let empty_two = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("emptyone,emptytwo".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                assert_eq!(
                    empty_two["note"], "Nothing carries all of these tags yet.",
                    "{empty_two}"
                );

                // Warm cache on "emptyone" first, then tag songs via tags::put -> cache must invalidate!
                let put1 = super::super::tags::put(
                    State(p.clone()),
                    Json(serde_json::from_value(json!({ "track_id": 11, "label": "emptyone" })).unwrap()),
                )
                .await;
                assert_eq!(put1.status(), StatusCode::OK);
                // Ensure second tag has strictly newer created_at
                tokio::time::sleep(Duration::from_millis(5)).await;
                let put2 = super::super::tags::put(
                    State(p.clone()),
                    Json(serde_json::from_value(json!({ "uri": STREAM_URL, "label": "emptyone" })).unwrap()),
                )
                .await;
                assert_eq!(put2.status(), StatusCode::OK);

                // Now /v1/home/tag?labels=emptyone returns both own songs (newest-tagged first)
                let own_only = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("emptyone".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                let items = own_only["items"].as_array().unwrap();
                assert_eq!(items.len(), 2, "own tagged songs show immediately: {own_only}");
                assert_eq!(items[0]["title"], "Stream Song", "{own_only}");
                assert_eq!(items[0]["playable"], "tidal:track:501", "{own_only}");
                assert_eq!(items[0]["tags"], json!(["emptyone"]), "{own_only}");
                assert_eq!(items[1]["title"], "Phone Song", "{own_only}");
                assert_eq!(items[1]["plays_from"]["service"], "library", "{own_only}");
                assert_eq!(items[1]["sources"][0]["track_id"], 11, "{own_only}");
                assert_eq!(items[1]["tags"], json!(["emptyone"]), "{own_only}");

                // Tag both with "dub" too and check Pinakes merge (no duplicate for STREAM_URL, Qobuz added!)
                let _ = super::super::tags::put(
                    State(p.clone()),
                    Json(serde_json::from_value(json!({ "track_id": 11, "label": "dub" })).unwrap()),
                )
                .await;
                tokio::time::sleep(Duration::from_millis(5)).await;
                let _ = super::super::tags::put(
                    State(p.clone()),
                    Json(serde_json::from_value(json!({ "uri": STREAM_URL, "label": "dub" })).unwrap()),
                )
                .await;
                pin_include_stream.store(true, std::sync::atomic::Ordering::SeqCst);
                let merged = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("dub".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                let merged_items = merged["items"].as_array().unwrap();
                assert_eq!(
                    merged_items.len(),
                    3,
                    "own stream song merges with Pinakes card + own phone song + Pinakes other: {merged}"
                );
                assert_eq!(merged_items[0]["title"], "Stream Song", "{merged}");
                assert_eq!(merged_items[0]["tags"], json!(["dub", "emptyone"]), "{merged}");
                assert!(
                    merged_items[0]["sources"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|s| s["service"] == "qobuz"),
                    "merged Pinakes row preserves Qobuz also_on source: {merged}"
                );
                assert_eq!(merged_items[1]["title"], "Phone Song", "{merged}");
                assert_eq!(merged_items[2]["title"], "Pinakes Other", "{merged}");

                // When Pinakes is down, own tagged songs still show with partial=true
                clear_cache_for(&p);
                pin_down.store(true, std::sync::atomic::Ordering::SeqCst);
                let fallback = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("dub".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                assert_eq!(fallback["partial"], true, "{fallback}");
                assert_eq!(fallback["items"].as_array().unwrap().len(), 2, "{fallback}");
                assert_eq!(fallback["items"][0]["title"], "Stream Song", "{fallback}");

                // Untagging removes immediately
                pin_down.store(false, std::sync::atomic::Ordering::SeqCst);
                let del = super::super::tags::delete(
                    State(p.clone()),
                    Query(serde_json::from_value(json!({ "uri": STREAM_URL, "label": "emptyone" })).unwrap()),
                )
                .await;
                assert_eq!(del.status(), StatusCode::OK);
                let after_del = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("emptyone".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                let after_items = after_del["items"].as_array().unwrap();
                assert_eq!(after_items.len(), 1, "{after_del}");
                assert_eq!(after_items[0]["title"], "Phone Song", "{after_del}");

                // Canonical MBID tagged locally still merges with a Pinakes card whose `uri` becomes a
                // higher-ranked `also_on` link while `entry_uris` carries the `isrc_cache`-backed `c.uri`.
                const CANON_REC: &str =
                    "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
                let _ = p.store.put(
                    super::super::PLAY_ORDER_KEY,
                    Some(&serde_json::to_string(&vec!["qobuz", "tidal"]).unwrap()),
                );
                p.isrc_cache.save_card(
                    STREAM_URL,
                    &card(json!({
                        "id": "pin-stream-rec",
                        "uri": STREAM_URL,
                        "status": "ok",
                        "type": "MusicRecording",
                        "name": "Stream Song",
                        "mbid": "44444444-4444-4444-8444-444444444444",
                        "isrc": ISRC_MIX,
                        "also_on": [{ "uri": STREAM_ALT }]
                    })),
                    None,
                );
                super::super::data::change(&p, |l| {
                    l.tags.insert(
                        "t-canon".into(),
                        super::super::data::StoredTag {
                            uri: CANON_REC.into(),
                            label: "canontag".into(),
                            created_at: 9_999_999_999_999,
                            synced: false,
                            path: None,
                        },
                    );
                })
                .unwrap();
                clear_cache_for(&p);
                let canon_merged = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("canontag".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                let canon_items = canon_merged["items"].as_array().unwrap();
                assert_eq!(
                    canon_items
                        .iter()
                        .filter(|x| x["title"] == "Stream Song")
                        .count(),
                    1,
                    "Pinakes card resolved to Qobuz winner must merge via entry_uris isrc_cache: {canon_merged}"
                );
                assert_eq!(canon_items[0]["uri"], STREAM_ALT, "{canon_merged}");
                assert_eq!(canon_items[0]["tags"], json!(["canontag", "dub"]), "{canon_merged}");

                // Making a tagged public collection private or deleting it invalidates the tag cache.
                let me_key = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
                let col_id = pm_pubky::ids::timestamp_id(1_700_000_000_999_000);
                let col_uri = format!("pubky://{me_key}/pub/social/v1/posts/{col_id}");
                super::super::data::change(&p, |l| {
                    l.playlists.insert(
                        col_id.clone(),
                        super::super::data::StoredCollection {
                            id: col_id.clone(),
                            playlist: pm_pubky::schemas::Playlist::new("Public Mix", None, None, vec![]),
                            visibility: "public".into(),
                            synced: true,
                            priv_head: None,
                            pub_head: Some("h1".into()),
                            base: None,
                            pub_retry: false,
                            local_sources: Default::default(),
                        },
                    );
                    l.tags.insert(
                        "t-col".into(),
                        super::super::data::StoredTag {
                            uri: col_uri.clone(),
                            label: "emptycol".into(),
                            created_at: 9_999_999_999_998,
                            synced: true,
                            path: None,
                        },
                    );
                })
                .unwrap();
                clear_cache_for(&p);
                let with_col = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("emptycol".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                assert_eq!(with_col["items"].as_array().unwrap().len(), 1, "{with_col}");
                assert!(
                    with_col["partial"].is_null(),
                    "cached collection tag view must not be partial before visibility change: {with_col}"
                );
                assert_eq!(with_col["items"][0]["artist"], "Owner Name", "{with_col}");
                let vis_resp = super::super::collections::visibility(
                    State(p.clone()),
                    Path(col_id.clone()),
                    Json(serde_json::from_value(json!({ "public": false })).unwrap()),
                )
                .await;
                assert_eq!(vis_resp.status(), StatusCode::OK);
                let after_priv = body_json(
                    explore_section(
                        State(p.clone()),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("emptycol".into()),
                            ..Default::default()
                        }),
                    )
                    .await,
                )
                .await;
                assert!(
                    after_priv["items"].as_array().unwrap().is_empty(),
                    "making collection private clears cached tag page: {after_priv}"
                );
            })
            .await;

        let local_empty = data::Local::default();
        let (_, sp_site, _) = classify_non_library_tag_uri(
            &p,
            &local_empty,
            "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
        )
        .unwrap();
        assert_eq!(sp_site.as_deref(), Some("Spotify"));

        srv_task.abort();
        p.close();
    }

    #[tokio::test]
    async fn phone_following_skips_locally_unfollowed_authors_before_limit_and_hydration() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        const BOB: &str = "bdcw5rdyfxswnpnxnmepn5com3xm83rfazphcfp9zkxxqsow6ycy";
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";
        const ME: &str = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
        let col_bob = pm_pubky::ids::timestamp_id(1_700_000_000_500_000);
        let col_alice = pm_pubky::ids::timestamp_id(1_700_000_000_400_000);
        let bob_track = "https://tidal.com/browse/track/991";
        let alice_track = "https://tidal.com/browse/track/992";
        let looked_up_bob = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let looked_up_bob_c = looked_up_bob.clone();

        let srv = Router::new()
            .route(
                "/v0/stream/posts",
                get({
                    let col_bob = col_bob.clone();
                    let col_alice = col_alice.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let col_bob = col_bob.clone();
                        let col_alice = col_alice.clone();
                        async move {
                            let skip: u32 = q.get("skip").and_then(|s| s.parse().ok()).unwrap_or(0);
                            if skip > 0 {
                                return Json(json!([]));
                            }
                            Json(json!([
                                {
                                    "details": {
                                        "id": col_bob,
                                        "author": BOB,
                                        "uri": format!("pubky://{BOB}/pub/social/v1/posts/{col_bob}"),
                                        "content": json!({ "name": "Bob Mix", "items": [{ "uri": bob_track }] }).to_string(),
                                        "indexed_at": 1_700_000_000_500i64
                                    }
                                },
                                {
                                    "details": {
                                        "id": col_alice,
                                        "author": ALICE,
                                        "uri": format!("pubky://{ALICE}/pub/social/v1/posts/{col_alice}"),
                                        "content": json!({ "name": "Alice Mix", "items": [{ "uri": alice_track }] }).to_string(),
                                        "indexed_at": 1_700_000_000_400i64
                                    }
                                }
                            ]))
                        }
                    }
                }),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(|Json(body): Json<Value>| async move {
                    let ids = body["user_ids"].as_array().cloned().unwrap_or_default();
                    let out: Vec<Value> = ids
                        .into_iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .map(|id| {
                            json!({
                                "details": { "id": id, "name": if id == ALICE { "Alice" } else { "Bob" }, "links": [] },
                                "relationship": { "following": true, "followed_by": false },
                                "counts": { "followers": 1, "following": 1 }
                            })
                        })
                        .collect();
                    Json(json!(out))
                }),
            )
            .route(
                "/v1/resources/lookup",
                post(move |Json(body): Json<Value>| {
                    let looked_up_bob = looked_up_bob_c.clone();
                    async move {
                        let uris = body["uris"].as_array().cloned().unwrap_or_default();
                        if uris.iter().any(|u| u.as_str() == Some(bob_track)) {
                            looked_up_bob.store(true, std::sync::atomic::Ordering::SeqCst);
                            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": "down" })))
                                .into_response();
                        }
                        Json(json!([])).into_response()
                    }
                }),
            )
            .route("/v1/search", get(|| async { Json(json!({ "items": [], "total": 0 })) }));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_task = tokio::spawn(async move { axum::serve(listener, srv).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: Some(format!("pubky{ME}")),
            tidal: Default::default(),
        })
        .unwrap();
        super::super::item::keep_service_track(
            "tidal",
            "992",
            super::super::item::SvcTrackMeta {
                title: "Alice Track".into(),
                artist: Some("Alice".into()),
                album: None,
                album_id: None,
                image: Some("https://img.example/alice.jpg".into()),
                duration_ms: Some(120_000),
            },
        );
        super::super::data::change(&p, |l| {
            l.following.insert(
                BOB.into(),
                super::super::data::FollowEntry {
                    on: false,
                    at: pm_pubky::ids::now_micros() / 1_000_000,
                },
            );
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

        super::super::data::TEST_DISCOVERY
            .scope(disc, async {
                let resp = explore_section(
                    State(p.clone()),
                    Path("following".into()),
                    Query(HomeQuery {
                        limit: Some(1),
                        ..Default::default()
                    }),
                )
                .await;
                assert_eq!(resp.status(), StatusCode::OK);
                let b = axum::body::to_bytes(resp.into_body(), 1024 * 64).await.unwrap();
                let v: Value = serde_json::from_slice(&b).unwrap();
                let cols = v["collections"].as_array().unwrap();
                assert_eq!(cols.len(), 1, "Alice fills the limit=1 slot: {v}");
                assert_eq!(cols[0]["id"], col_alice, "{v}");
                assert!(
                    !looked_up_bob.load(std::sync::atomic::Ordering::SeqCst),
                    "Bob's unfollowed collection must not be hydrated via Pinakes lookup"
                );
                assert!(
                    v["partial"].is_null(),
                    "Bob's unfollowed collection must not trigger spurious partial: {v}"
                );
            })
            .await;

        srv_task.abort();
        p.close();
    }

    #[tokio::test]
    async fn inflight_tag_read_never_repopulates_cache_after_invalidation() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        use tokio::sync::Notify;

        let search_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hold_first = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let entered_first = Arc::new(Notify::new());
        let release_first = Arc::new(Notify::new());

        let search_calls_c = search_calls.clone();
        let hold_first_c = hold_first.clone();
        let entered_first_c = entered_first.clone();
        let release_first_c = release_first.clone();

        let srv = Router::new()
            .route(
                "/v1/search",
                get(move || {
                    let search_calls = search_calls_c.clone();
                    let hold_first = hold_first_c.clone();
                    let entered_first = entered_first_c.clone();
                    let release_first = release_first_c.clone();
                    async move {
                        let n = search_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if n == 0 && hold_first.load(std::sync::atomic::Ordering::SeqCst) {
                            entered_first.notify_one();
                            release_first.notified().await;
                        }
                        Json(json!({ "items": [], "facets": { "tags": [] }, "total": 0 }))
                    }
                }),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(|Json(body): Json<Value>| async move {
                    let ids = body["user_ids"].as_array().cloned().unwrap_or_default();
                    let out: Vec<Value> = ids
                        .into_iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .map(|id| {
                            json!({
                                "details": { "id": id, "name": "Owner Name", "links": [] },
                                "counts": { "followers": 0, "following": 0 }
                            })
                        })
                        .collect();
                    Json(json!(out))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_task = tokio::spawn(async move { axum::serve(listener, srv).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![super::super::songs::Song {
                id: 21,
                file: "inflight.flac".into(),
                title: "Inflight Song".into(),
                artists: vec!["Inflight Artist".into()],
                album: Some("Inflight Album".into()),
                album_artist: None,
                year: Some(2024),
                track_no: None,
                disc_no: None,
                duration_ms: Some(180_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 100,
                cover: None,
                canonical: Some("https://musicbrainz.org/isrc/USRC17609991".into()),
            }])
            .unwrap(),
        )
        .unwrap();

        let me_key = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: Some(format!("pubky{me_key}")),
            tidal: Default::default(),
        })
        .unwrap();
        p.isrc_cache
            .save_isrc_recs("USRC17609991", &["55555555-5555-4555-8555-555555555555".into()]);

        let col_id = pm_pubky::ids::timestamp_id(1_700_000_001_111_000);
        let col_uri = format!("pubky://{me_key}/pub/social/v1/posts/{col_id}");
        super::super::data::change(&p, |l| {
            l.playlists.insert(
                col_id.clone(),
                super::super::data::StoredCollection {
                    id: col_id.clone(),
                    playlist: pm_pubky::schemas::Playlist::new("Inflight Mix", None, None, vec![]),
                    visibility: "public".into(),
                    synced: true,
                    priv_head: None,
                    pub_head: Some("h1".into()),
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
            l.tags.insert(
                "t-col-inflight".into(),
                super::super::data::StoredTag {
                    uri: col_uri.clone(),
                    label: "inflightmix".into(),
                    created_at: 9_999_999_999_998,
                    synced: true,
                    path: None,
                },
            );
        })
        .unwrap();
        let put_song = super::super::tags::put(
            State(p.clone()),
            Json(serde_json::from_value(json!({ "track_id": 21, "label": "inflightmix" })).unwrap()),
        )
        .await;
        assert_eq!(put_song.status(), StatusCode::OK);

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

        super::super::data::TEST_DISCOVERY
            .scope(disc.clone(), async {
                clear_cache_for(&p);
                let p_req = p.clone();
                let disc_req = disc.clone();
                let req1 = tokio::spawn(super::super::data::TEST_DISCOVERY.scope(disc_req, async move {
                    explore_section(
                        State(p_req),
                        Path("tag".into()),
                        Query(HomeQuery {
                            labels: Some("inflightmix".into()),
                            ..Default::default()
                        }),
                    )
                    .await
                }));

                tokio::time::timeout(Duration::from_secs(5), entered_first.notified())
                    .await
                    .expect("first request reached Pinakes");

                // While request 1 is in flight at Pinakes, untag the song and make the collection private.
                let del_song = super::super::tags::delete(
                    State(p.clone()),
                    Query(
                        serde_json::from_value(json!({ "track_id": 21, "label": "inflightmix" })).unwrap(),
                    ),
                )
                .await;
                assert_eq!(del_song.status(), StatusCode::OK);
                let vis_resp = super::super::collections::visibility(
                    State(p.clone()),
                    Path(col_id.clone()),
                    Json(serde_json::from_value(json!({ "public": false })).unwrap()),
                )
                .await;
                assert_eq!(vis_resp.status(), StatusCode::OK);

                hold_first.store(false, std::sync::atomic::Ordering::SeqCst);
                release_first.notify_one();

                let r1 = req1.await.unwrap();
                assert_eq!(r1.status(), StatusCode::OK);
                let b1 = axum::body::to_bytes(r1.into_body(), 1024 * 64).await.unwrap();
                let v1: Value = serde_json::from_slice(&b1).unwrap();
                assert_eq!(v1["identity_pending"], false, "test requires cacheable response: {v1}");
                assert!(v1["partial"].is_null(), "test requires non-partial response: {v1}");
                assert_eq!(v1["items"].as_array().unwrap().len(), 2, "stale snapshot had both: {v1}");

                // Next request must not read the stale response back out of the cache.
                let r2 = explore_section(
                    State(p.clone()),
                    Path("tag".into()),
                    Query(HomeQuery {
                        labels: Some("inflightmix".into()),
                        ..Default::default()
                    }),
                )
                .await;
                assert_eq!(r2.status(), StatusCode::OK);
                let b2 = axum::body::to_bytes(r2.into_body(), 1024 * 64).await.unwrap();
                let v2: Value = serde_json::from_slice(&b2).unwrap();
                assert!(
                    v2["items"].as_array().unwrap().is_empty(),
                    "in-flight read must not repopulate cleared cache with removed tag or private collection: {v2}"
                );
                assert_eq!(
                    search_calls.load(std::sync::atomic::Ordering::SeqCst),
                    2,
                    "second request must bypass stale cache and query Pinakes fresh"
                );
            })
            .await;

        srv_task.abort();
        p.close();
    }

    #[tokio::test]
    async fn phone_tag_page_sets_in_library_for_pinakes_card_matching_local_song() {
        use axum::{routing::get, Json, Router};
        const REC_URL: &str = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
        const OTHER_REC: &str = "https://musicbrainz.org/recording/66666666-6666-4666-8666-666666666666";

        let pinakes = Router::new().route(
            "/v1/search",
            get(|| async move {
                Json(json!({
                    "items": [
                        {
                            "id": "r-local",
                            "uri": "https://open.spotify.com/track/spot77",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Local Match Track",
                            "mbid": "44444444-4444-4444-8444-444444444444",
                            "also_on": [{"uri": "https://tidal.com/browse/track/77"}]
                        },
                        {
                            "id": "r-conflict",
                            "uri": OTHER_REC,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Different Recording Same ISRC",
                            "isrc": "USRC17600077",
                            "also_on": [{"uri": "https://tidal.com/browse/track/78"}]
                        },
                        {
                            "id": "r-unmatched-isrc",
                            "uri": "https://musicbrainz.org/isrc/USRC17600099",
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Unmatched Phone ISRC Track",
                            "also_on": [{"uri": "https://tidal.com/browse/track/79"}]
                        }
                    ],
                    "facets": {"tags": [{"label": "dub", "count": 3}]},
                    "total": 3
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move { axum::serve(listener, pinakes).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![
                super::super::songs::Song {
                    id: 7,
                    file: "local.flac".into(),
                    title: "Local Match Track".into(),
                    artists: vec!["Phone Artist".into()],
                    album: Some("Phone Album".into()),
                    album_artist: None,
                    year: Some(2024),
                    track_no: None,
                    disc_no: None,
                    duration_ms: Some(150_000),
                    container: "flac".into(),
                    format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    bytes: 100,
                    cover: None,
                    canonical: Some(REC_URL.into()),
                },
                super::super::songs::Song {
                    id: 8,
                    file: "local-unmatched.flac".into(),
                    title: "Unmatched Phone ISRC Track".into(),
                    artists: vec!["Phone Artist".into()],
                    album: None,
                    album_artist: None,
                    year: None,
                    track_no: None,
                    disc_no: None,
                    duration_ms: Some(120_000),
                    container: "flac".into(),
                    format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    bytes: 100,
                    cover: None,
                    canonical: None,
                },
            ])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        // Cache the local songs' ISRCs so r-conflict shares ISRC while differing on recording MBID
        // and r-unmatched-isrc matches song 8 (canonical: None).
        p.isrc_cache.record_song_probe(7, Some("USRC17600077".into()));
        p.isrc_cache.record_song_probe(8, Some("USRC17600099".into()));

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

        super::super::data::TEST_DISCOVERY
            .scope(disc, async {
                clear_cache_for(&p);
                let resp = explore_section(
                    State(p.clone()),
                    Path("tag".into()),
                    Query(HomeQuery {
                        labels: Some("dub".into()),
                        ..Default::default()
                    }),
                )
                .await;
                assert_eq!(resp.status(), StatusCode::OK);
                let body = axum::body::to_bytes(resp.into_body(), 1024 * 64).await.unwrap();
                let v: Value = serde_json::from_slice(&body).unwrap();
                let items = v["items"].as_array().unwrap();
                assert_eq!(
                    items.len(),
                    2,
                    "conflicting MBID on same ISRC must not match local song: {v}"
                );
                let item = items.iter().find(|x| x["in_library"]["id"] == 7).unwrap();
                assert_eq!(item["plays_from"]["service"], "library", "{v}");
                assert_eq!(
                    item["page"], REC_URL,
                    "library winner uses MusicBrainz recording page instead of external Spotify link: {v}"
                );
                assert!(
                    item["entry_uris"]
                        .as_array()
                        .is_some_and(|eus| eus.iter().any(|u| u == "https://open.spotify.com/track/spot77")),
                    "original card uri remains in entry_uris: {v}"
                );
                let unmatched = items.iter().find(|x| x["in_library"]["id"] == 8).unwrap();
                assert_eq!(
                    unmatched["page"], "track:8",
                    "local song without canonical uses track:<id> page instead of external isrc link: {v}"
                );
            })
            .await;

        srv.abort();
        p.close();
    }

    #[tokio::test]
    async fn phone_yours_makes_local_phone_songs_playable_and_resolves_playlist_authors() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";
        const LOCAL_REC: &str = "https://musicbrainz.org/recording/55555555-5555-4555-8555-555555555555";
        let col_id = pm_pubky::ids::timestamp_id(1_700_000_000_300_000);
        let col_uri = format!("pubky://{ALICE}/pub/social/v1/posts/{col_id}");

        let srv_app = Router::new()
            .route(
                "/v1/search",
                get({
                    let col_uri = col_uri.clone();
                    move || {
                        let col_uri = col_uri.clone();
                        async move {
                            Json(json!({
                                "items": [
                                    {
                                        "id": "r-local",
                                        "uri": LOCAL_REC,
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Local Tagged Song",
                                        "also_on": [{"uri": "https://tidal.com/browse/track/88"}]
                                    },
                                    {
                                        "id": "p-col",
                                        "uri": col_uri,
                                        "status": "ok",
                                        "type": "MusicPlaylist",
                                        "name": "Alice Collection"
                                    }
                                ],
                                "total": 2
                            }))
                        }
                    }
                }),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(|| async move {
                    Json(json!([{
                        "details": {
                            "id": ALICE,
                            "name": "Alice",
                            "links": []
                        },
                        "counts": { "followers": 1, "following": 0 }
                    }]))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move { axum::serve(listener, srv_app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![super::super::songs::Song {
                id: 9,
                file: "mine.flac".into(),
                title: "Local Tagged Song".into(),
                artists: vec!["Me".into()],
                album: Some("My Album".into()),
                album_artist: None,
                year: Some(2025),
                track_no: None,
                disc_no: None,
                duration_ms: Some(120_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 100,
                cover: None,
                canonical: Some(LOCAL_REC.into()),
            }])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: Some(format!("pubky{ALICE}")),
            tidal: Default::default(),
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

        super::super::data::TEST_DISCOVERY
            .scope(disc, async {
                // Without any streaming service connected, local phone song still plays from library
                let resp = explore_section(
                    State(p.clone()),
                    Path("yours".into()),
                    Query(HomeQuery::default()),
                )
                .await;
                assert_eq!(resp.status(), StatusCode::OK);
                let body = axum::body::to_bytes(resp.into_body(), 1024 * 64).await.unwrap();
                let v: Value = serde_json::from_slice(&body).unwrap();
                let items = v["items"].as_array().unwrap();
                let song = items
                    .iter()
                    .find(|x| x["kind"] == "track")
                    .expect("local phone song in yours");
                assert_eq!(song["in_library"]["id"], 9, "yours sets in_library: {v}");
                assert_eq!(
                    song["plays_from"]["service"], "library",
                    "yours plays local song from library without streaming services: {v}"
                );
                assert!(
                    song["sources"].as_array().is_some_and(|srcs| srcs
                        .iter()
                        .any(|s| s["service"] == "library" && s["available"] == true)),
                    "yours includes available library source: {v}"
                );
                let pl = items
                    .iter()
                    .find(|x| x["kind"] == "playlist")
                    .expect("shared collection in yours");
                assert_eq!(
                    pl["artist"], "Alice",
                    "yours resolves shared collection author: {v}"
                );
            })
            .await;

        srv.abort();
        p.close();
    }

    #[tokio::test]
    async fn phone_yours_and_tag_skip_ambiguous_isrc_multi_recording_and_conflicting_also_on() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy";
        const REC_1: &str = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        const REC_2: &str = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
        const REC_3: &str = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";
        const REC_4: &str = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
        let col_id = pm_pubky::ids::timestamp_id(1_700_000_000_400_000);
        let col_uri = format!("pubky://{ALICE}/pub/social/v1/posts/{col_id}");

        let srv_app = Router::new()
            .route(
                "/v1/search",
                get({
                    let col_uri = col_uri.clone();
                    move || {
                        let col_uri = col_uri.clone();
                        async move {
                            Json(json!({
                                "items": [
                                    {
                                        "id": "c-multi",
                                        "uri": "https://open.spotify.com/track/sp-multi",
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Multi Recording Track",
                                        "recordings": [REC_1, REC_2],
                                        "also_on": [
                                            {"uri": REC_1},
                                            {"uri": REC_2},
                                            {"uri": "https://tidal.com/browse/track/8888"}
                                        ]
                                    },
                                    {
                                        "id": "c-ambig-isrc",
                                        "uri": "https://open.spotify.com/track/sp-ambig",
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Ambig ISRC Track",
                                        "isrc": "USAMB2400001",
                                        "also_on": [{"uri": "https://tidal.com/browse/track/7777"}]
                                    },
                                    {
                                        "id": "c-multi-rec",
                                        "uri": REC_3,
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Primary Rec With Second Rec",
                                        "also_on": [
                                            {"uri": REC_4},
                                            {"uri": "https://tidal.com/browse/track/6666"}
                                        ]
                                    },
                                    {
                                        "id": "c-conflict",
                                        "uri": REC_3,
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Primary Rec Conflicting Tidal",
                                        "also_on": [{"uri": "https://tidal.com/browse/track/5555"}]
                                    },
                                    {
                                        "id": "c-facts-ambig",
                                        "uri": "https://open.spotify.com/track/sp-facts",
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Facts Ambig ISRC Track",
                                        "facts": {"isrc": "USAMB2400001"},
                                        "also_on": [{"uri": "https://tidal.com/browse/track/4444"}]
                                    },
                                    {
                                        "id": "c-rec4",
                                        "uri": REC_4,
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Separate Rec4",
                                        "also_on": [{"uri": "https://tidal.com/browse/track/4040"}]
                                    },
                                    {
                                        "id": "p-col",
                                        "uri": col_uri,
                                        "status": "ok",
                                        "type": "MusicPlaylist",
                                        "name": "Alice Collection"
                                    }
                                ],
                                "facets": {"tags": [{"label": "dub", "count": 6}]},
                                "total": 7
                            }))
                        }
                    }
                }),
            )
            .route(
                "/v0/stream/users/by_ids",
                post(|| async move { (StatusCode::SERVICE_UNAVAILABLE, "down") }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move { axum::serve(listener, srv_app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        let song = |id: i64, title: &str, canonical: Option<&str>| super::super::songs::Song {
            id,
            file: format!("{id}.flac"),
            title: title.into(),
            artists: vec!["Local".into()],
            album: None,
            album_artist: None,
            year: None,
            track_no: None,
            disc_no: None,
            duration_ms: Some(120_000),
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            bytes: 100,
            cover: None,
            canonical: canonical.map(str::to_string),
        };
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![
                song(
                    9,
                    "Wrong Multi Local",
                    Some("https://tidal.com/browse/track/8888"),
                ),
                song(10, "Wrong Ambig ISRC Local", None),
                song(
                    11,
                    "Wrong Multi Rec Local",
                    Some("https://tidal.com/browse/track/6666"),
                ),
            ])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: Some(format!("pubky{ALICE}")),
            tidal: Default::default(),
        })
        .unwrap();

        p.isrc_cache.save_isrc_recs(
            "USAMB2400001",
            &[
                "11111111-1111-4111-8111-111111111111".into(),
                "22222222-2222-4222-8222-222222222222".into(),
            ],
        );
        p.isrc_cache.record_song_probe(10, Some("USAMB2400001".into()));
        p.isrc_cache.save_card(
            "https://tidal.com/browse/track/5555",
            &serde_json::from_value(json!({
                "id": "seed-5555",
                "uri": "https://tidal.com/browse/track/5555",
                "status": "ok",
                "type": "MusicRecording",
                "mbid": "44444444-4444-4444-8444-444444444444"
            }))
            .unwrap(),
            None,
        );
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

        super::super::data::TEST_DISCOVERY
            .scope(disc, async {
                // 1) /v1/home/yours: multi-recording, ambiguous-ISRC, and conflicting also_on cards
                // must never play another song; failed Nexus keeps playlist row with partial: true.
                let resp = explore_section(
                    State(p.clone()),
                    Path("yours".into()),
                    Query(HomeQuery::default()),
                )
                .await;
                assert_eq!(resp.status(), StatusCode::OK);
                let body = axum::body::to_bytes(resp.into_body(), 1024 * 64).await.unwrap();
                let v: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(v["partial"], true, "failed author lookup marks partial: {v}");
                let items = v["items"].as_array().unwrap();
                let pl = items
                    .iter()
                    .find(|x| x["kind"] == "playlist")
                    .expect("playlist row preserved when Nexus fails");
                assert!(pl["artist"].is_null(), "failed Nexus leaves artist null: {pl}");
                for forbidden in [
                    "c-multi",
                    "c-ambig-isrc",
                    "c-multi-rec",
                    "c-conflict",
                    "c-facts-ambig",
                ] {
                    assert!(
                        !items.iter().any(|x| x["pinakes_id"] == forbidden),
                        "yours must not make unsafe card {forbidden} playable: {v}"
                    );
                }
                assert!(
                    items
                        .iter()
                        .any(|x| x["pinakes_id"] == "c-rec4" && x["playable"] == "tidal:track:4040"),
                    "unrelated unambiguous card still plays: {v}"
                );

                // 2) /v1/home/tag?labels=dub: same safety, plus c-multi-rec (REC_3) never merges with c-rec4 (REC_4).
                clear_cache_for(&p);
                let resp = explore_section(
                    State(p.clone()),
                    Path("tag".into()),
                    Query(HomeQuery {
                        labels: Some("dub".into()),
                        ..Default::default()
                    }),
                )
                .await;
                assert_eq!(resp.status(), StatusCode::OK);
                let body = axum::body::to_bytes(resp.into_body(), 1024 * 64).await.unwrap();
                let v: Value = serde_json::from_slice(&body).unwrap();
                let items = v["items"].as_array().unwrap();
                for forbidden in [
                    "c-multi",
                    "c-ambig-isrc",
                    "c-multi-rec",
                    "c-conflict",
                    "c-facts-ambig",
                ] {
                    assert!(
                        !items.iter().any(|x| x["pinakes_id"] == forbidden),
                        "tag page must not make unsafe card {forbidden} playable: {v}"
                    );
                }
                let rec4 = items
                    .iter()
                    .find(|x| x["pinakes_id"] == "c-rec4")
                    .expect("c-rec4 present on tag page");
                assert_eq!(rec4["playable"], "tidal:track:4040", "{rec4}");
                assert!(
                    !rec4["entry_uris"]
                        .as_array()
                        .is_some_and(|eus| eus.iter().any(|u| u == REC_3)),
                    "c-multi-rec (REC_3) must not merge into REC_4: {rec4}"
                );
            })
            .await;

        srv.abort();
        p.close();
    }
}
