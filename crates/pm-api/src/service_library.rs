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
    let kind =
        Kind::parse(&kind).ok_or_else(|| ApiError::not_found("tracks, albums, artists or playlists"))?;
    let who = asking();
    let page = match source.as_str() {
        "tidal" => {
            if tidal::load_user(&s, &who).is_some() {
                official_page(&s, kind, q.offset, q.limit).await?
            } else if let Some(sess) = crate::tidal_unofficial::session_of(&s, &who).await {
                let v1 = tidal::endpoints(&s).v1_base;
                pm_sources::tidal::library::page(&s.http_client(), &v1, &sess, kind, q.offset, q.limit)
                    .await
                    .map_err(ApiError::from)?
            } else {
                return Err(ApiError::new(
                    StatusCode::PRECONDITION_FAILED,
                    "sign in to TIDAL on the Sources page first",
                ));
            }
        }
        "qobuz" => {
            let (app, sess) = crate::qobuz::ready(&s, &who)?;
            pm_sources::qobuz::library::page(&s.http_client(), &app, &sess.token, kind, q.offset, q.limit)
                .await
                .map_err(|e| crate::qobuz::failed(&s, e))?
        }
        _ => return Err(ApiError::not_found("a library is read from TIDAL or Qobuz")),
    };
    let lib = s.library.lock().expect("library poisoned");
    let mut page = page;
    for h in page.items.iter_mut() {
        crate::streaming::mark_library(&lib, h);
    }
    Ok(Json(page))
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
        url: format!("https://tidal.com/browse/playlist/{id}"),
    })
}

/// A TIDAL playlist's songs (`playlist:<id>`) for the person: through the official API when they
/// signed in that way, else their full-tracks session.
pub(crate) async fn tidal_playlist(s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
    let id = plain_id(id)?;
    let who = asking();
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
    {
        for h in hits {
            tracks.push(SourceTrack {
                title: h.title,
                track_no: None,
                duration_ms: h.duration_ms,
                format: "TIDAL".into(),
                url: h.uri.unwrap_or_default(),
                artist: h.creator,
            });
        }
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
    })
}

/// The track ids of a playlist (official API), in its order, at most 1000; other items (videos)
/// left out.
async fn playlist_track_ids(s: &NodeState, id: &str, cc: &str) -> Result<Vec<String>, ApiError> {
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
