//! Home in phone mode (`GET /v1/home/{section}`): Pinakes' music rows, asked by the phone itself
//! (music `type=`s only, as the node asks them): trending songs, albums and artists, and what is
//! new on Pubky. A card shows only when it has a link on a service this phone plays (TIDAL or
//! Qobuz, signed in here), and its song plays from there; the rest of Pubky stays on the node.
//! Each section is kept a few minutes, as on the node. The answer has the node's shape
//! (`HomeSection`: `{section, items, note?, error?}`).

use super::{err, qobuz, tidal, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::pinakes::{Card, PinakesClient, SearchQuery};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The rows the phone has.
pub const SECTIONS: [&str; 5] = [
    "trending-songs",
    "trending-albums",
    "trending-artists",
    "new",
    "tag",
];

/// How long a row is kept.
const TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Deserialize, Default)]
pub(crate) struct HomeQuery {
    window: Option<String>,
    limit: Option<usize>,
    labels: Option<String>,
}

fn client() -> Option<&'static PinakesClient> {
    static C: OnceLock<Option<PinakesClient>> = OnceLock::new();
    C.get_or_init(|| {
        // No contact of the person's goes out: the app's plain name
        let cfg = pm_pubky::PmPubkyConfig {
            user_agent_contact: "Odeion app".into(),
            ..Default::default()
        };
        PinakesClient::new(&cfg).ok()
    })
    .as_ref()
}

type Kept = Mutex<HashMap<String, (Instant, Value)>>;

fn kept() -> &'static Kept {
    static K: OnceLock<Kept> = OnceLock::new();
    K.get_or_init(Default::default)
}

/// The service link of a card on a service this phone plays: its own URI, else one of its "also
/// on" links. `(service, kind, id, page URL)`.
fn service_link(
    c: &Card,
    tidal_on: bool,
    qobuz_on: bool,
) -> Option<(&'static str, &'static str, String, String)> {
    std::iter::once(c.uri.as_str())
        .chain(c.also_on.iter().map(|a| a.uri.as_str()))
        .find_map(|u| {
            let (svc, kind, id) = super::item::service_item_of_url(u)?;
            let on = (svc == "tidal" && tidal_on) || (svc == "qobuz" && qobuz_on);
            on.then(|| (svc, kind, id, u.to_string()))
        })
}

fn kind_of(c: &Card) -> Option<&'static str> {
    match c.type_.as_deref()? {
        "MusicRecording" => Some("track"),
        "MusicAlbum" | "MusicRelease" => Some("album"),
        "MusicGroup" => Some("artist"),
        _ => None,
    }
}

/// A card as a Home item (the node's `DiscoverItem` fields the page reads).
pub(crate) fn item_of(c: &Card, tidal_on: bool, qobuz_on: bool) -> Option<Value> {
    let kind = kind_of(c)?;
    let (svc, skind, id, page) = service_link(c, tidal_on, qobuz_on)?;
    // (the card's kind and its link's must agree: an album card never plays one song)
    if skind != kind {
        return None;
    }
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
        "playable": (kind == "track").then(|| format!("{svc}:track:{id}")),
        "also_on": [],
    }))
}

pub(crate) async fn section(
    State(p): State<Arc<Phone>>,
    Path(name): Path<String>,
    Query(q): Query<HomeQuery>,
) -> Response {
    if !SECTIONS.contains(&name.as_str()) {
        return err(StatusCode::NOT_FOUND, "no such Home row on this phone");
    }
    let (tidal_on, qobuz_on) = (tidal::streams(&p), qobuz::ready(&p).is_ok());
    let limit = q.limit.unwrap_or(12).clamp(1, 60);
    let window = q
        .window
        .filter(|w| ["24h", "7d", "30d"].contains(&w.as_str()))
        .unwrap_or_else(|| "7d".into());
    if name == "tag" {
        let labels = q.labels.unwrap_or_default();
        if labels.trim().is_empty() {
            return Json(json!({ "section": "tag", "items": [], "tags": [], "note": "No tag given." }))
                .into_response();
        }
        let key = format!("tag|{labels}|{limit}|{tidal_on}|{qobuz_on}");
        if let Some((at, v)) = kept().lock().expect("home kept").get(&key) {
            if at.elapsed() < TTL {
                return Json(v.clone()).into_response();
            }
        }
        let Some(c) = client() else {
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
                let items: Vec<Value> = page
                    .items
                    .iter()
                    .filter(|c| c.is_ok())
                    .filter_map(|c| item_of(c, tidal_on, qobuz_on))
                    .take(limit)
                    .collect();
                let note = items
                    .is_empty()
                    .then_some("Nothing carries all of these tags yet.");
                json!({ "section": "tag", "items": items, "tags": tags, "note": note })
            }
            Err(e) => {
                return Json(json!({ "section": "tag", "items": [], "tags": [], "error": e.to_string() }))
                    .into_response();
            }
        };
        kept()
            .lock()
            .expect("home kept")
            .insert(key, (Instant::now(), v.clone()));
        return Json(v).into_response();
    }
    let key = format!("{name}|{window}|{limit}|{tidal_on}|{qobuz_on}");
    if let Some((at, v)) = kept().lock().expect("home kept").get(&key) {
        if at.elapsed() < TTL {
            return Json(v.clone()).into_response();
        }
    }
    // Nothing plays here without a service: no row, not an empty one
    if !tidal_on && !qobuz_on {
        return Json(json!({"section": name, "items": []})).into_response();
    }
    let Some(c) = client() else {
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
        _ => SearchQuery {
            type_: Some("MusicRecording,MusicAlbum,MusicGroup".into()),
            sort: Some("recent".into()),
            limit: Some(limit * 3),
            ..Default::default()
        },
    };
    let v = match c.search(&query).await {
        Ok(page) => {
            let items: Vec<Value> = page
                .items
                .iter()
                .filter(|c| c.is_ok())
                .filter_map(|c| item_of(c, tidal_on, qobuz_on))
                .take(limit)
                .collect();
            json!({"section": name, "items": items})
        }
        // (said, and not kept: it is asked again next time)
        Err(e) => return Json(json!({"section": name, "items": [], "error": e.to_string()})).into_response(),
    };
    kept()
        .lock()
        .expect("home kept")
        .insert(key, (Instant::now(), v.clone()));
    Json(v).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(v: Value) -> Card {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn a_card_shows_with_a_link_on_a_service_the_phone_plays() {
        let song = card(
            json!({"id": "r1", "uri": "https://musicbrainz.org/recording/x", "status": "ok", "type": "MusicRecording",
            "name": "Says", "image": "https://img/x.jpg",
            "also_on": [{"uri": "https://tidal.com/browse/track/42"}, {"uri": "https://open.qobuz.com/track/7"}]}),
        );
        let it = item_of(&song, true, false).unwrap();
        assert_eq!(it["playable"], "tidal:track:42");
        assert_eq!(it["kind"], "track");
        let it = item_of(&song, false, true).unwrap();
        assert_eq!(it["playable"], "qobuz:track:7");
        assert!(
            item_of(&song, false, false).is_none(),
            "no service here: not shown"
        );
        // An album card whose only link is a song is not an album here
        let album = card(
            json!({"id": "a1", "uri": "https://musicbrainz.org/release-group/y", "status": "ok", "type": "MusicAlbum",
            "name": "Spaces", "also_on": [{"uri": "https://tidal.com/browse/track/42"}]}),
        );
        assert!(item_of(&album, true, true).is_none());
        // Not music: never
        let other = card(
            json!({"id": "o", "uri": "https://tidal.com/browse/track/1", "status": "ok", "type": "Movie"}),
        );
        assert!(item_of(&other, true, true).is_none());
        // A picture that isn't https is left out
        let plain = card(
            json!({"id": "p", "uri": "https://tidal.com/browse/album/5", "status": "ok", "type": "MusicAlbum",
            "name": "A", "image": "http://img/a.jpg"}),
        );
        assert_eq!(item_of(&plain, true, false).unwrap()["image"], Value::Null);
    }
}
