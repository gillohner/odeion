//! `GET /v1/sources/{tidal|qobuz}/library/{kind}?offset=&limit=`: the asking person's own music
//! on a service (saved songs, albums, artists, their playlists), read live with their own
//! sign-in, never anyone else's. The phone answers the same route with the same
//! [`pm_sources::library::Page`] (pm-offline `phone::library`), so one Library page works in both.
//!
//! TIDAL: the official API when the person signed in that way (`openapi.tidal.com/v2`
//! `userCollection*` relationships, the readers Import uses), else their full-tracks session
//! (TIDAL's v1 favourites, `pm_sources::tidal::library`, as the phone reads them). Qobuz: its
//! favourites and playlists (`pm_sources::qobuz::library`). Import into the node's bookmarks stays
//! where it is (Sources › TIDAL).

use crate::accounts::asking;
use crate::state::NodeState;
use crate::tidal;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use pm_sources::library::{bounds, Kind, Page};
use pm_sources::types::{SourceHit, SourceItem, SourceTrack};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct PageQuery {
    offset: Option<u32>,
    limit: Option<u32>,
}

pub(crate) async fn page(
    State(s): State<Arc<NodeState>>,
    Path((source, kind)): Path<(String, String)>,
    Query(q): Query<PageQuery>,
) -> ApiResult<Page> {
    let who = asking().own();
    crate::accounts::ASKING
        .scope(who.clone(), async move {
            let kind = Kind::parse(&kind)
                .ok_or_else(|| ApiError::not_found("tracks, albums, artists, playlists or new"))?;
            // New releases take many calls (up to ~150 on TIDAL's official API): one read at a time per
            // person and service (a second ask waits for it and takes its answer), kept a while; one that
            // failed answers the same for a few minutes
            // (per service account too, the sign-in looked at first: after a sign-out none are shown, after
            // another sign-in not the last account's)
            let account = if kind == Kind::New {
                signed_in_account(&s, &who, &source).await
            } else {
                None
            };
            let new_key = new_key(&source, &who.tag(), account.as_deref())
                .map(|k| format!("{}|{k}", s.db_path.display()))
                .unwrap_or_default();
            let _new_turn = if kind == Kind::New && account.is_some() {
                let turn = new_turn(&new_key).lock_owned().await;
                if let Some((at, p)) = new_cache().lock().expect("new cache").get(&new_key) {
                    if at.elapsed() < NEW_TTL {
                        return Ok(Json(p.clone()));
                    }
                }
                if let Some((at, status, message)) =
                    new_failed().lock().expect("new failed").get(&new_key).cloned()
                {
                    if at.elapsed() < NEW_RETRY {
                        return Err(ApiError::new(status, message));
                    }
                }
                Some(turn)
            } else {
                None
            };
            let page = page_from(&s, &who, &source, kind, &q).await;
            if kind == Kind::New && account.is_some() {
                // (a missing or refused sign-in is not kept: signing in shows the row at once)
                if let Err(e) = &page {
                    if !matches!(e.status.as_u16(), 401 | 403 | 412) {
                        let mut failed = new_failed().lock().expect("new failed");
                        failed.retain(|_, (at, _, _)| at.elapsed() < NEW_RETRY);
                        failed.insert(
                            new_key.clone(),
                            (std::time::Instant::now(), e.status, e.message.clone()),
                        );
                    }
                }
            }
            let page = page?;
            let lib = s.library.lock().expect("library poisoned");
            let mut page = page;
            for h in page.items.iter_mut() {
                crate::streaming::mark_library(&lib, h);
            }
            if kind == Kind::New && account.is_some() {
                new_cache()
                    .lock()
                    .expect("new cache")
                    .insert(new_key, (std::time::Instant::now(), page.clone()));
            }
            Ok(Json(page))
        })
        .await
}

/// What new releases are kept under: per service, person and service account (`account`: the id
/// signed in with, `None` when not signed in, which keeps nothing).
fn new_key(source: &str, who: &str, account: Option<&str>) -> Option<String> {
    account.map(|a| format!("{source}|{who}|{a}"))
}

fn account_key(user_id: Option<&str>, secret: &str) -> String {
    user_id
        .map(str::to_string)
        .filter(|x| !x.is_empty())
        .unwrap_or_else(|| blake3::hash(secret.as_bytes()).to_hex()[..16].to_string())
}

/// The account `who` is signed in to `source` with (its id; token hash when the service names
/// none), or `None` when not signed in: what new releases and saved tracks are kept under.
pub(crate) async fn signed_in_account(
    s: &NodeState,
    who: &crate::accounts::Who,
    source: &str,
) -> Option<String> {
    match source {
        "tidal" => match tidal::load_user(s, who) {
            Some(u) => Some(account_key(
                u.user_id.as_deref(),
                u.refresh_token.as_deref().unwrap_or(&u.access_token),
            )),
            None => crate::tidal_unofficial::session_of(s, who).await.map(|sess| {
                account_key(
                    sess.user_id.as_deref(),
                    sess.refresh_token.as_deref().unwrap_or(&sess.access_token),
                )
            }),
        },
        "qobuz" => crate::qobuz::ready(s, who)
            .ok()
            .map(|(_, sess)| account_key(sess.user_id.as_deref(), &sess.token)),
        _ => None,
    }
}

/// One page of the person's music on `source`, read live.
async fn page_from(
    s: &NodeState,
    who: &crate::accounts::Who,
    source: &str,
    kind: Kind,
    q: &PageQuery,
) -> Result<Page, ApiError> {
    Ok(match source {
        "tidal" => {
            if tidal::load_user(s, who).is_some() {
                official_page(s, kind, q.offset, q.limit).await?
            } else if let Some(sess) = crate::tidal_unofficial::session_of(s, who).await {
                let v1 = tidal::endpoints(s).v1_base;
                pm_sources::tidal::library::page(&s.http_client(), &v1, &sess, kind, q.offset, q.limit)
                    .await
                    .map_err(ApiError::from)?
            } else {
                return Err(ApiError::new(
                    StatusCode::PRECONDITION_FAILED,
                    "sign in to TIDAL under Settings › Music services first",
                ));
            }
        }
        "qobuz" => {
            let (app, sess) = crate::qobuz::ready(s, who)?;
            pm_sources::qobuz::library::page(&s.http_client(), &app, &sess.token, kind, q.offset, q.limit)
                .await
                .map_err(|e| crate::qobuz::failed(s, e))?
        }
        _ => return Err(ApiError::not_found("a library is read from TIDAL or Qobuz")),
    })
}

/// Saved tracks plus any plain-language note if a service stopped early.
pub(crate) struct SavedTracks {
    pub items: Vec<(String, SourceHit)>,
    pub notes: Vec<String>,
}

/// How long saved tracks are kept per service, person and account.
const SAVED_TTL: std::time::Duration = std::time::Duration::from_secs(300);
/// How long a read of them that gave nothing answers the same without asking the service again.
const SAVED_RETRY: std::time::Duration = std::time::Duration::from_secs(60);
/// How long a collection waits for them; the read goes on and the next look finds them.
#[cfg(not(test))]
const SAVED_WAIT: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(test)]
const SAVED_WAIT: std::time::Duration = std::time::Duration::from_millis(300);
/// How long such a read may go on.
const SAVED_READ: std::time::Duration = std::time::Duration::from_secs(120);
/// How many saved tracks are read per service.
const SAVED_MAX: u32 = 500;

/// Saved tracks on the asking person's connected services (`tidal`, `qobuz`), up to
/// [`SAVED_MAX`] per service, with a note when a service has more or didn't answer. They are read
/// once per `(service, person, account)` in a task of its own, kept [`SAVED_TTL`], and waited for
/// [`SAVED_WAIT`] in all: a slow service never holds a collection up, and a preview dropped by the
/// next key press doesn't drop the read.
pub(crate) async fn saved_tracks(s: &Arc<NodeState>) -> SavedTracks {
    let who = asking().own();
    let until = tokio::time::Instant::now() + SAVED_WAIT;
    let mut wanted: Vec<(&str, Option<SavedKey>)> = Vec::new();
    for src in ["tidal", "qobuz"] {
        if !s.source_enabled(src) {
            continue;
        }
        match tokio::time::timeout_at(until, signed_in_account(s, &who, src)).await {
            Ok(Some(account)) => {
                let key = SavedKey {
                    db: s.db_path.clone(),
                    service: src,
                    who: who.tag(),
                    account,
                };
                start_saved_read(s, &who, &key);
                wanted.push((src, Some(key)));
            }
            Ok(None) => {}
            Err(_) => wanted.push((src, None)),
        }
    }
    let mut out = Vec::new();
    let mut notes = Vec::new();
    for (src, key) in wanted {
        let reading = key
            .as_ref()
            .and_then(|k| saved_reads().lock().expect("saved reads").get(k).cloned());
        if let Some(mut done) = reading {
            let _ = tokio::time::timeout_at(until, done.changed()).await;
        }
        let kept = key.as_ref().and_then(kept_saved);
        let Some((mut items, note)) = kept else {
            notes.push(format!(
                "Your saved {} tracks are still being read; they join in when you look again",
                crate::discover::service_title(src)
            ));
            continue;
        };
        {
            let lib = s.library.lock().expect("library poisoned");
            for h in &mut items {
                h.library_track_id = None;
                h.library_album_id = None;
                crate::streaming::mark_library(&lib, h);
            }
        }
        notes.extend(note);
        out.extend(items.into_iter().map(|h| (src.to_string(), h)));
    }
    SavedTracks { items: out, notes }
}

fn kept_saved(key: &SavedKey) -> Option<(Vec<SourceHit>, Option<String>)> {
    saved_store()
        .lock()
        .expect("saved cache")
        .entries
        .get(key)
        .filter(|(until, _, _)| *until > std::time::Instant::now())
        .map(|(_, items, note)| (items.clone(), note.clone()))
}

/// Starts the read of `key` unless one runs or its answer is kept.
fn start_saved_read(s: &Arc<NodeState>, who: &crate::accounts::Who, key: &SavedKey) {
    let mut reads = saved_reads().lock().expect("saved reads");
    if reads.contains_key(key) || kept_saved(key).is_some() {
        return;
    }
    let (done, wait) = tokio::sync::watch::channel(());
    reads.insert(key.clone(), wait);
    drop(reads);
    /// Ends the read's entry however the task ends (`done` goes with it, waking who waits).
    struct Ended(SavedKey, #[allow(dead_code)] tokio::sync::watch::Sender<()>);
    impl Drop for Ended {
        fn drop(&mut self) {
            saved_reads().lock().expect("saved reads").remove(&self.0);
        }
    }
    let scope = key.scope();
    let src = key.service;
    let ended = Ended(key.clone(), done);
    let (s, who, key) = (s.clone(), who.clone(), key.clone());
    let round = saved_store()
        .lock()
        .expect("saved cache")
        .rounds
        .get(&scope)
        .copied()
        .unwrap_or(0);
    crate::accounts::spawn_asking(async move {
        let _ended = ended;
        let mut items = Vec::new();
        let more = tokio::time::timeout(SAVED_READ, read_saved(&s, &who, src, &mut items))
            .await
            .unwrap_or_else(|_| Err(ApiError::new(StatusCode::GATEWAY_TIMEOUT, "it took too long")));
        let title = crate::discover::service_title(src);
        let note = match &more {
            Err(e) => {
                tracing::debug!(source = src, "saved tracks: {}", e.message);
                Some(format!("Saved {title} tracks could not be read completely"))
            }
            Ok(true) => Some(format!("Showing the first {} saved {title} tracks", items.len())),
            Ok(false) => None,
        };
        let keep = if more.is_ok() || !items.is_empty() {
            SAVED_TTL
        } else {
            SAVED_RETRY
        };
        let now = std::time::Instant::now();
        let mut store = saved_store().lock().expect("saved cache");
        // (signed out meanwhile for this person and service on this node: discard stale results)
        if store.rounds.get(&scope).copied().unwrap_or(0) == round {
            store.entries.retain(|_, (until, _, _)| *until > now);
            store.entries.insert(key, (now + keep, items, note));
        }
    });
}

/// Reads the saved tracks of `who` into `items` (what came before a failure stays) and says
/// whether there are more.
async fn read_saved(
    s: &NodeState,
    who: &crate::accounts::Who,
    src: &str,
    items: &mut Vec<SourceHit>,
) -> Result<bool, ApiError> {
    if src == "tidal" && tidal::load_user(s, who).is_some() {
        // The official API lists ids 20 at a time from the start: once for all, not once per page
        let (ids, more) = ids_page(s, "/userCollectionTracks/me/relationships/items", 0, SAVED_MAX).await?;
        for chunk in ids.chunks(20) {
            items.extend(tidal::track_hits(s, chunk).await?.0);
        }
        in_order_of(&ids, items, |h| {
            h.id.split_once(':').map(|(_, id)| id.to_string())
        });
        return Ok(more);
    }
    let mut offset = 0u32;
    loop {
        let q = PageQuery {
            offset: Some(offset),
            limit: Some(50),
        };
        let p = page_from(s, who, src, Kind::Tracks, &q).await?;
        items.extend(p.items);
        match p.next {
            Some(n) if n > offset && n < SAVED_MAX => offset = n,
            next => return Ok(next.is_some_and(|n| n > offset)),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SavedScope {
    db: std::path::PathBuf,
    service: &'static str,
    who: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SavedKey {
    db: std::path::PathBuf,
    service: &'static str,
    who: String,
    account: String,
}

impl SavedKey {
    fn scope(&self) -> SavedScope {
        SavedScope {
            db: self.db.clone(),
            service: self.service,
            who: self.who.clone(),
        }
    }
}

/// `(good until, tracks, note)` and per-`(node, service, person)` invalidation rounds.
#[derive(Default)]
struct SavedStore {
    rounds: std::collections::HashMap<SavedScope, u64>,
    entries: std::collections::HashMap<SavedKey, (std::time::Instant, Vec<SourceHit>, Option<String>)>,
}

fn saved_store() -> &'static std::sync::Mutex<SavedStore> {
    static C: std::sync::OnceLock<std::sync::Mutex<SavedStore>> = std::sync::OnceLock::new();
    C.get_or_init(Default::default)
}

type SavedReads = std::sync::Mutex<std::collections::HashMap<SavedKey, tokio::sync::watch::Receiver<()>>>;

/// The reads on their way, by key; the channel closes when one ends.
fn saved_reads() -> &'static SavedReads {
    static R: std::sync::OnceLock<SavedReads> = std::sync::OnceLock::new();
    R.get_or_init(Default::default)
}

/// Drops cached saved tracks for one person and service on `s` (on sign-out so a switch of
/// accounts never sees the previous account's tracks, without disturbing anyone else).
pub(crate) fn clear_saved_tracks_for(s: &NodeState, who: &crate::accounts::Who, service: &'static str) {
    let scope = SavedScope {
        db: s.db_path.clone(),
        service,
        who: who.tag(),
    };
    let mut store = saved_store().lock().expect("saved cache");
    let r = store.rounds.entry(scope.clone()).or_insert(0);
    *r = r.wrapping_add(1);
    store.entries.retain(|k, _| k.scope() != scope);
}

#[cfg(test)]
pub(crate) fn clear_saved_tracks_cache() {
    // Entries are keyed per node `db_path`, so separate tests never share cached tracks; clearing
    // globally here would evict other parallel tests mid-run.
}

/// How long new releases are kept per person and service.
const NEW_TTL: std::time::Duration = std::time::Duration::from_secs(30 * 60);

type NewCache = std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, Page)>>;

/// How long a failed "new" read answers the same without asking the service again.
const NEW_RETRY: std::time::Duration = std::time::Duration::from_secs(5 * 60);

type NewFailed =
    std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, StatusCode, String)>>;

fn new_failed() -> &'static NewFailed {
    static F: std::sync::OnceLock<NewFailed> = std::sync::OnceLock::new();
    F.get_or_init(Default::default)
}

/// The turn for one person's "new" read on one service.
fn new_turn(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    static T: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    > = std::sync::OnceLock::new();
    T.get_or_init(Default::default)
        .lock()
        .expect("new turns")
        .entry(key.to_string())
        .or_default()
        .clone()
}

fn new_cache() -> &'static NewCache {
    static C: std::sync::OnceLock<NewCache> = std::sync::OnceLock::new();
    C.get_or_init(Default::default)
}

/// How many releases of one saved artist "new" looks at (official API).
const NEW_RELEASES_PER_ARTIST: usize = 100;

/// An album resource's id and release day.
fn release_of(al: &Value) -> Option<(SourceHit, i64)> {
    let id = al["id"].as_str()?;
    let day = al["attributes"]["releaseDate"]
        .as_str()
        .and_then(pm_sources::library::day_of)?;
    Some((
        SourceHit {
            id: id.to_string(),
            ..Default::default()
        },
        day,
    ))
}

/// Albums of the artists the person saved (official API), released lately, newest first.
async fn official_new(s: &NodeState, limit: u32) -> Result<Page, ApiError> {
    let cc = tidal::country(s);
    let (artists, _) = ids_page(
        s,
        "/userCollectionArtists/me/relationships/items",
        0,
        pm_sources::library::NEW_ARTISTS as u32,
    )
    .await?;
    let mut releases: Vec<(SourceHit, i64)> = Vec::new();
    for a in artists {
        // (one artist TIDAL won't list is skipped, not the row)
        let Ok(v) = tidal::get_json(
            s,
            &format!("/artists/{a}/relationships/albums"),
            &[("countryCode", cc.clone()), ("include", "albums".into())],
        )
        .await
        else {
            continue;
        };
        let mut dated = std::collections::HashSet::new();
        for al in v["included"].as_array().into_iter().flatten() {
            if let Some(r) = release_of(al) {
                dated.insert(r.0.id.clone());
                releases.push(r);
            }
        }
        // TIDAL lists an artist's albums in no date order, 20 a page: the pages after the first
        // too (up to NEW_RELEASES_PER_ARTIST), then their dates 20 at a time. A page that doesn't
        // answer ends it with what came
        let mut listed = v["data"].as_array().map_or(0, Vec::len);
        let mut undated = Vec::new();
        let mut next = v["links"]["next"].as_str().map(str::to_string);
        for _ in 0..NEW_RELEASES_PER_ARTIST / 20 {
            let Some(link) = next.take().filter(|_| listed < NEW_RELEASES_PER_ARTIST) else {
                break;
            };
            let Ok(p) = tidal::get_json(s, &link, &[]).await else {
                break;
            };
            for id in p["data"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|d| d["id"].as_str())
            {
                listed += 1;
                if !dated.contains(id) {
                    undated.push(id.to_string());
                }
            }
            next = p["links"]["next"].as_str().map(str::to_string);
        }
        for chunk in undated.chunks(20) {
            let mut q: Vec<(&str, String)> = vec![("countryCode", cc.clone())];
            for id in chunk {
                q.push(("filter[id]", id.clone()));
            }
            let Ok(d) = tidal::get_json(s, "/albums", &q).await else {
                break;
            };
            releases.extend(d["data"].as_array().into_iter().flatten().filter_map(release_of));
        }
    }
    let ids: Vec<String> =
        pm_sources::library::newest(releases, pm_sources::library::today(), limit as usize)
            .into_iter()
            .map(|h| h.id)
            .collect();
    let mut items = Vec::new();
    for chunk in ids.chunks(20) {
        items.extend(tidal::album_hits(s, chunk).await?);
    }
    in_order_of(&ids, &mut items, |h| {
        h.id.split_once(':').map(|(_, id)| id.to_string())
    });
    Ok(Page {
        source: "tidal".into(),
        kind: Kind::New.as_str().into(),
        items,
        total: None,
        next: None,
    })
}

/// The ids of a `userCollection*` relationship from `offset`, `limit` of them, and whether more
/// follow.
async fn ids_page(
    s: &NodeState,
    path: &str,
    offset: u32,
    limit: u32,
) -> Result<(Vec<String>, bool), ApiError> {
    let want = (offset + limit) as usize;
    let ids = tidal::relationship_ids(
        s,
        path,
        &[("countryCode", tidal::country(s)), ("sort", "-addedAt".into())],
        want + 1,
    )
    .await?;
    let more = ids.len() > want;
    Ok((
        ids.into_iter()
            .skip(offset as usize)
            .take(limit as usize)
            .collect(),
        more,
    ))
}

async fn official_page(
    s: &NodeState,
    kind: Kind,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<Page, ApiError> {
    let (offset, limit) = bounds(offset, limit);
    let path = match kind {
        Kind::New => return official_new(s, limit).await,
        Kind::Tracks => "/userCollectionTracks/me/relationships/items",
        Kind::Albums => "/userCollectionAlbums/me/relationships/items",
        Kind::Artists => "/userCollectionArtists/me/relationships/items",
        Kind::Playlists => "/userCollectionPlaylists/me/relationships/items",
    };
    let (ids, more) = ids_page(s, path, offset, limit).await?;
    let mut items = Vec::new();
    for chunk in ids.chunks(20) {
        let hits = match kind {
            Kind::Tracks => tidal::track_hits(s, chunk).await?.0,
            Kind::Albums => tidal::album_hits(s, chunk).await?,
            Kind::Artists => tidal::artist_hits(s, chunk).await?,
            Kind::Playlists => playlist_hits(s, chunk).await?,
            Kind::New => Vec::new(),
        };
        items.extend(hits);
    }
    in_order_of(&ids, &mut items, |h| {
        h.id.split_once(':').map(|(_, id)| id.to_string())
    });
    Ok(Page {
        source: "tidal".into(),
        kind: kind.as_str().into(),
        next: more.then_some(offset + ids.len() as u32),
        total: None,
        items,
    })
}

/// A TIDAL id the official API names: letters, digits and dashes (playlists are uuids).
fn plain_id(id: &str) -> Result<&str, ApiError> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(ApiError::bad_request("bad TIDAL playlist id"));
    }
    Ok(id)
}

/// Playlists as hits, by id (≤ 20 per call), with their cover.
async fn playlist_hits(s: &NodeState, ids: &[String]) -> Result<Vec<SourceHit>, ApiError> {
    let mut q: Vec<(&str, String)> = vec![("countryCode", tidal::country(s)), ("include", "coverArt".into())];
    for id in ids.iter().take(20) {
        q.push(("filter[id]", id.clone()));
    }
    let v = tidal::get_json(s, "/playlists", &q).await?;
    let inc = tidal::included(&v);
    Ok(v["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| official_playlist_hit(&inc, p))
        .collect())
}

fn official_playlist_hit(inc: &tidal::Included<'_>, p: &Value) -> Option<SourceHit> {
    let id = p["id"].as_str().filter(|i| plain_id(i).is_ok())?;
    let a = &p["attributes"];
    Some(SourceHit {
        id: format!("playlist:{id}"),
        title: a["name"].as_str()?.to_string(),
        creator: None,
        year: None,
        downloads: a["numberOfItems"].as_u64(),
        image: tidal::artwork_url(inc, p),
        kind: "playlist".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: None,
        album: None,
        album_url: None,
        url: format!("https://tidal.com/browse/playlist/{id}"),
    })
}

/// A TIDAL playlist's songs (`playlist:<id>`) for the person: through the official API when they
/// signed in that way, else their full-tracks session.
pub(crate) async fn tidal_playlist(s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
    let id = plain_id(id)?;
    let who = asking().own();
    crate::accounts::ASKING
        .scope(who.clone(), async move {
            if tidal::load_user(s, &who).is_none() {
                if let Some(sess) = crate::tidal_unofficial::session_of(s, &who).await {
                    let v1 = tidal::endpoints(s).v1_base;
                    return pm_sources::tidal::library::playlist(&s.http_client(), &v1, &sess, id)
                        .await
                        .map_err(ApiError::from);
                }
            }
            let cc = tidal::country(s);
            let v = tidal::get_json(
                s,
                &format!("/playlists/{id}"),
                &[("countryCode", cc.clone()), ("include", "coverArt".into())],
            )
            .await?;
            let inc = tidal::included(&v);
            let hit = official_playlist_hit(&inc, &v["data"]);
            // The playlist's songs in its order, repeats kept; a video is not a song
            let ids = playlist_track_ids(s, id, &cc).await?;
            let mut unique: Vec<String> = Vec::new();
            for t in &ids {
                if !unique.contains(t) {
                    unique.push(t.clone());
                }
            }
            let mut found = std::collections::HashMap::new();
            for chunk in unique.chunks(20) {
                for h in tidal::track_hits(s, chunk).await?.0 {
                    if let Some((_, tid)) = h.id.split_once(':') {
                        found.insert(tid.to_string(), h);
                    }
                }
            }
            let hits: Vec<SourceHit> = ids.iter().filter_map(|t| found.get(t).cloned()).collect();
            let mut tracks = Vec::new();
            for h in hits {
                tracks.push(SourceTrack {
                    title: h.title,
                    track_no: None,
                    disc_no: None,
                    duration_ms: h.duration_ms,
                    format: "TIDAL".into(),
                    url: h.uri.unwrap_or_default(),
                    artist: h.creator,
                    image: h.image,
                    album: h.album,
                    album_url: h.album_url,
                });
            }
            tracks.retain(|t| !t.url.is_empty());
            Ok(SourceItem {
                source: "tidal".into(),
                id: format!("playlist:{id}"),
                title: v["data"]["attributes"]["name"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                creator: None,
                year: None,
                description: v["data"]["attributes"]["description"]
                    .as_str()
                    .filter(|d| !d.is_empty())
                    .map(str::to_string),
                licence: None,
                image: hit.and_then(|h| h.image),
                url: format!("https://tidal.com/browse/playlist/{id}"),
                tracks,
                library_album_id: None,
                ..Default::default()
            })
        })
        .await
}

/// The track ids of a playlist (official API), in its order, at most 1000; other items (videos)
/// left out.
pub(crate) async fn playlist_track_ids(s: &NodeState, id: &str, cc: &str) -> Result<Vec<String>, ApiError> {
    let mut out = Vec::new();
    let mut page = tidal::get_json(
        s,
        &format!("/playlists/{id}/relationships/items"),
        &[("countryCode", cc.to_string())],
    )
    .await?;
    for _ in 0..50 {
        out.extend(track_ids_of(&page));
        if out.len() >= 1000 {
            break;
        }
        let Some(next) = page["links"]["next"].as_str().map(str::to_string) else {
            break;
        };
        page = tidal::get_json(s, &next, &[]).await?;
    }
    out.truncate(1000);
    Ok(out)
}

/// The ids of a relationship page's `tracks` entries, in order.
fn track_ids_of(page: &Value) -> Vec<String> {
    page["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["type"].as_str() == Some("tracks"))
        .filter_map(|d| d["id"].as_str().map(str::to_string))
        .collect()
}

/// `GET /v1/sources/{tidal}/discover`: Discover for the asking person (songs in the vein of the
/// ones they saved, not saved, each with its reason), the same all week (kept per person).
pub(crate) async fn discover(
    State(s): State<Arc<NodeState>>,
    Path(source): Path<String>,
) -> ApiResult<pm_sources::library::Picks> {
    if source != "tidal" {
        return Err(ApiError::not_found("Discover reads TIDAL"));
    }
    let who = asking().own();
    crate::accounts::ASKING
        .scope(who.clone(), async move {
            // The sign-in first: the week's copy is the TIDAL account's, and none shows once signed out
            enum Way {
                Official(Option<String>, String),
                Full(pm_sources::tidal::full::Session),
            }
            let way = if let Some(u) = tidal::load_user(&s, &who) {
                Way::Official(u.user_id, u.refresh_token.unwrap_or(u.access_token))
            } else if let Some(sess) = crate::tidal_unofficial::session_of(&s, &who).await {
                Way::Full(sess)
            } else {
                return Err(ApiError::new(
                    StatusCode::PRECONDITION_FAILED,
                    "sign in to TIDAL under Settings › Music services first",
                ));
            };
            let account = match &way {
                Way::Official(u, secret) => account_key(u.as_deref(), secret),
                Way::Full(sess) => account_key(
                    sess.user_id.as_deref(),
                    sess.refresh_token.as_deref().unwrap_or(&sess.access_token),
                ),
            };
            let key = format!(
                "{}|{source}|{}|{account}|{}",
                s.db_path.display(),
                who.tag(),
                pm_sources::library::week()
            );
            // One read at a time per person and account (a second ask, another tab, waits for it and
            // takes its answer: dozens of TIDAL calls are not made twice)
            let _turn = new_turn(&format!("discover|{key}")).lock_owned().await;
            if let Some(p) = discover_kept().lock().expect("discover kept").get(&key) {
                return Ok(Json(p.clone()));
            }
            // A Discover that found nothing or failed a moment ago (TIDAL busy or rate-limited) answers
            // the same for a few minutes: each Home visit would otherwise ask TIDAL the same dozens of
            // pages again
            if let Some(r) = discover_recent().get(&key) {
                return r.map(Json).map_err(ApiError::from);
            }
            let picks = match way {
                Way::Official(..) => official_discover(&s).await,
                Way::Full(sess) => {
                    let v1 = tidal::endpoints(&s).v1_base;
                    pm_sources::tidal::library::discover(&s.http_client(), &v1, &sess)
                        .await
                        .map_err(ApiError::from)
                }
            };
            let picks = picks.map_err(|e| pm_sources::SourceError::new(e.status, e.message));
            discover_recent().note(&key, &picks);
            let picks = picks.map_err(ApiError::from)?;
            // (one read from part of the saved songs is kept only a while: see discover_recent)
            if !picks.items.is_empty() && !picks.partial {
                let mut kept = discover_kept().lock().expect("discover kept");
                // (last week's go)
                let week = format!("|{}", pm_sources::library::week());
                kept.retain(|k, _| k.ends_with(&week));
                kept.insert(key, picks.clone());
            }
            Ok(Json(picks))
        })
        .await
}

pub(crate) type DiscoverKept =
    std::sync::Mutex<std::collections::HashMap<String, pm_sources::library::Picks>>;

fn discover_recent() -> &'static pm_sources::library::DiscoverRecent {
    static F: std::sync::OnceLock<pm_sources::library::DiscoverRecent> = std::sync::OnceLock::new();
    F.get_or_init(Default::default)
}

pub(crate) fn discover_kept() -> &'static DiscoverKept {
    static K: std::sync::OnceLock<DiscoverKept> = std::sync::OnceLock::new();
    K.get_or_init(Default::default)
}

/// Discover through TIDAL's official API: the newest saved songs' similar songs (which answer
/// on this node's probe), nothing saved.
async fn official_discover(s: &NodeState) -> Result<pm_sources::library::Picks, ApiError> {
    let cc = tidal::country(s);
    // Every saved song (up to DISCOVER_KNOWN, newest first) is left out; the newest are the seeds.
    // A later page TIDAL doesn't answer (its rate limit slows the pages after the first few) ends
    // the read with what came, rather than the row
    let (saved, cut) = tidal::relationship_ids_partial(
        s,
        "/userCollectionTracks/me/relationships/items",
        &[("countryCode", cc.clone()), ("sort", "-addedAt".into())],
        pm_sources::library::DISCOVER_KNOWN,
    )
    .await?;
    let known: std::collections::HashSet<String> = saved
        .iter()
        .map(|id| format!("{}{id}", tidal::TRACK_URI_PREFIX))
        .collect();
    let seed_ids: Vec<String> = saved
        .iter()
        .take(pm_sources::library::DISCOVER_SEEDS)
        .cloned()
        .collect();
    let mut seed_hits = tidal::track_hits(s, &seed_ids).await?.0;
    // (TIDAL answers a batch in its own order: the newest saved first, as their reasons go)
    in_order_of(&seed_ids, &mut seed_hits, |h| {
        h.id.split_once(':').map(|(_, id)| id.to_string())
    });
    let mut seeds = Vec::new();
    for seed in &seed_hits {
        let Some(id) = seed.id.strip_prefix("track:") else {
            continue;
        };
        // (one seed TIDAL won't answer for is skipped)
        let Ok(similar) = tidal::relationship_ids(
            s,
            &format!("/tracks/{id}/relationships/similarTracks"),
            &[("countryCode", cc.clone())],
            15,
        )
        .await
        else {
            continue;
        };
        let similar: Vec<String> = similar.into_iter().take(15).collect();
        let mut hits = tidal::track_hits(s, &similar)
            .await
            .map(|h| h.0)
            .unwrap_or_default();
        in_order_of(&similar, &mut hits, |h| {
            h.id.split_once(':').map(|(_, id)| id.to_string())
        });
        seeds.push((seed.title.clone(), hits));
    }
    let mut picks = pm_sources::library::mix("tidal", seeds, &known, pm_sources::library::DISCOVER_PICKS);
    picks.partial = cut;
    Ok(picks)
}

/// Put `items` in the order of `ids` (TIDAL answers a batch by id in its own order); an item whose
/// id isn't there goes last.
fn in_order_of<T>(ids: &[String], items: &mut [T], id_of: impl Fn(&T) -> Option<String>) {
    let at = |t: &T| {
        id_of(t)
            .and_then(|i| ids.iter().position(|x| *x == i))
            .unwrap_or(usize::MAX)
    };
    items.sort_by_key(at);
}

#[cfg(test)]
mod tests {
    /// New releases are kept per service account, and nothing is kept or answered from the cache
    /// while not signed in (for Qobuz and a TIDAL full-tracks sign-in the last account's showed for
    /// 30 minutes after a sign-out or another sign-in)
    #[test]
    fn new_releases_are_kept_per_signed_in_account() {
        assert_eq!(
            super::new_key("qobuz", "owner", None),
            None,
            "signed out: nothing kept"
        );
        assert_eq!(super::new_key("tidal", "owner", None), None);
        let a = super::new_key("qobuz", "owner", Some("1001"));
        assert!(a.is_some());
        assert_ne!(
            a,
            super::new_key("qobuz", "owner", Some("2002")),
            "another account"
        );
        assert_ne!(
            a,
            super::new_key("tidal", "owner", Some("1001")),
            "another service"
        );
        assert_ne!(
            a,
            super::new_key("qobuz", "listener-1", Some("1001")),
            "another person"
        );
    }

    #[test]
    fn hits_keep_the_order_tidal_listed_them_in() {
        let ids: Vec<String> = ["3", "1", "2"].iter().map(|s| s.to_string()).collect();
        let mut items = vec!["track:1", "track:9", "track:2", "track:3"];
        super::in_order_of(&ids, &mut items, |h| {
            h.split_once(':').map(|(_, i)| i.to_string())
        });
        assert_eq!(items, ["track:3", "track:1", "track:2", "track:9"]);
    }

    #[test]
    fn a_playlist_keeps_its_songs_not_its_videos() {
        let page = serde_json::json!({"data": [{"id": "2", "type": "tracks"}, {"id": "2", "type": "videos"}, {"id": "1", "type": "tracks"}, {"id": "2", "type": "tracks"}]});
        assert_eq!(super::track_ids_of(&page), ["2", "1", "2"]);
    }
}
