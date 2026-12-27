//! `GET /v1/sources/{tidal|qobuz}/library/{kind}?offset=&limit=`: the person's own music on the
//! service (saved songs, albums, artists, their playlists), read live with this phone's sign-in,
//! in the node's shape (`pm_sources::library::Page`), so the Library page shows it without an
//! import.

use super::{qobuz, source_err, tidal, Phone};
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::library::Kind;
use pm_sources::SourceError;
use serde::Deserialize;
use std::sync::Arc;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct PageQuery {
    offset: Option<u32>,
    limit: Option<u32>,
}

pub(crate) async fn page(
    State(p): State<Arc<Phone>>,
    Path((source, kind)): Path<(String, String)>,
    Query(q): Query<PageQuery>,
) -> Response {
    if let Err(e) = p.ensure_source_on(&source) {
        return source_err(e);
    }
    let Some(kind) = Kind::parse(&kind) else {
        return source_err(SourceError::not_found(
            "tracks, albums, artists, playlists or new",
        ));
    };
    // New releases take many calls: kept a while per person, service and account (the sign-in
    // first: none show once signed out, nor the last account's after another sign-in)
    let kept = |account: Option<&str>| {
        let key = format!("{}|{source}|{}", p.dir.display(), account.unwrap_or(""));
        let page = (kind == Kind::New)
            .then(|| new_kept().lock().expect("new kept").get(&key).cloned())
            .flatten()
            .filter(|(at, _)| at.elapsed() < NEW_TTL)
            .map(|(_, page)| page);
        (key, page)
    };
    let (new_key, r) = match source.as_str() {
        "tidal" => match tidal::session(&p).await {
            Ok(sess) => match kept(sess.user_id.as_deref()) {
                (_, Some(page)) => return Json(page).into_response(),
                (key, None) => (
                    key,
                    pm_sources::tidal::library::page(
                        &p.http,
                        &p.tidal.v1_base,
                        &sess,
                        kind,
                        q.offset,
                        q.limit,
                    )
                    .await,
                ),
            },
            Err(e) => (String::new(), Err(e)),
        },
        "qobuz" => match qobuz::ready(&p) {
            Ok((app, sess)) => match kept(sess.user_id.as_deref()) {
                (_, Some(page)) => return Json(page).into_response(),
                (key, None) => (
                    key,
                    pm_sources::qobuz::library::page(&p.http, &app, &sess.token, kind, q.offset, q.limit)
                        .await
                        .map_err(|e| qobuz::failed(&p, e)),
                ),
            },
            Err(e) => (String::new(), Err(e)),
        },
        _ => (
            String::new(),
            Err(SourceError::not_found("library pages are on TIDAL and Qobuz")),
        ),
    };
    match r {
        Ok(page) => {
            if kind == Kind::New && !new_key.is_empty() {
                new_kept()
                    .lock()
                    .expect("new kept")
                    .insert(new_key, (std::time::Instant::now(), page.clone()));
            }
            Json(page).into_response()
        }
        Err(e) => source_err(e),
    }
}

const NEW_TTL: std::time::Duration = std::time::Duration::from_secs(30 * 60);

type NewKept =
    std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, pm_sources::library::Page)>>;

/// New releases per person (the phone backend's folder) and service.
fn new_kept() -> &'static NewKept {
    static K: std::sync::OnceLock<NewKept> = std::sync::OnceLock::new();
    K.get_or_init(Default::default)
}

/// `GET /v1/sources/tidal/discover`: Discover with this phone's TIDAL (the newest saved songs'
/// radios, nothing saved, each with its reason), the same all week.
pub(crate) async fn discover(State(p): State<Arc<Phone>>, Path(source): Path<String>) -> Response {
    if let Err(e) = p.ensure_source_on(&source) {
        return source_err(e);
    }
    if source != "tidal" {
        return source_err(SourceError::not_found("Discover reads TIDAL"));
    }
    // The sign-in first: the week's copy is the TIDAL account's, and none shows once signed out
    let sess = match tidal::session(&p).await {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    let key = format!(
        "{}|{}|{}",
        p.dir.display(),
        sess.user_id.as_deref().unwrap_or(""),
        pm_sources::library::week()
    );
    // One read at a time per person and account (a second ask waits for it and takes its answer)
    let turn = discover_turn(&key);
    let _turn = turn.lock().await;
    if let Some(picks) = discover_kept().lock().expect("discover kept").get(&key) {
        return Json(picks.clone()).into_response();
    }
    // (one that found nothing or failed a moment ago answers the same for a few minutes, as on
    // the node: each Home visit would ask TIDAL the same pages again)
    if let Some(r) = discover_recent().get(&key) {
        return match r {
            Ok(picks) => Json(picks).into_response(),
            Err(e) => source_err(e),
        };
    }
    let r = pm_sources::tidal::library::discover(&p.http, &p.tidal.v1_base, &sess).await;
    discover_recent().note(&key, &r);
    match r {
        Ok(picks) => {
            // (one read from part of the saved songs is kept only a while, by discover_recent)
            if !picks.items.is_empty() && !picks.partial {
                let mut kept = discover_kept().lock().expect("discover kept");
                // (last week's go)
                let week = format!("|{}", pm_sources::library::week());
                kept.retain(|k, _| k.ends_with(&week));
                kept.insert(key, picks.clone());
            }
            Json(picks).into_response()
        }
        Err(e) => source_err(e),
    }
}

/// The turn for one person's and account's Discover read.
fn discover_turn(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    type Turns = std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>;
    static T: std::sync::OnceLock<Turns> = std::sync::OnceLock::new();
    T.get_or_init(Default::default)
        .lock()
        .expect("discover turns")
        .entry(key.to_string())
        .or_default()
        .clone()
}

fn discover_recent() -> &'static pm_sources::library::DiscoverRecent {
    static F: std::sync::OnceLock<pm_sources::library::DiscoverRecent> = std::sync::OnceLock::new();
    F.get_or_init(Default::default)
}

type DiscoverKept = std::sync::Mutex<std::collections::HashMap<String, pm_sources::library::Picks>>;

fn discover_kept() -> &'static DiscoverKept {
    static K: std::sync::OnceLock<DiscoverKept> = std::sync::OnceLock::new();
    K.get_or_init(Default::default)
}
