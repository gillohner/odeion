//! The person's own TIDAL music with a full-tracks session (TIDAL's v1 API, as python-tidal
//! reads it): the songs, albums and artists they saved (`/users/{id}/favorites/{kind}`), their
//! playlists and the ones they follow (`/users/{id}/playlistsAndFavoritePlaylists`), and one
//! playlist's songs (`/playlists/{uuid}`, `/playlists/{uuid}/items`). The phone reads these; the
//! node reads them too for someone signed in only that way.

use super::catalog::{album_hit, artist_hit, get, page_url, track_hit};
use super::full::Session;
use super::SOURCE_ID;
use crate::library::{bounds, next_offset, Kind, Page};
use crate::types::*;
use crate::{SourceError, StatusCode};
use serde_json::Value;

/// The most songs one playlist page reads (TIDAL's page limit is 100), and pages read.
const PLAYLIST_TRACKS: usize = 100;
const PLAYLIST_PAGES: usize = 10;

fn user_of(sess: &Session) -> Result<&str, SourceError> {
    sess.user_id
        .as_deref()
        .filter(|u| !u.is_empty() && u.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| SourceError::new(StatusCode::PRECONDITION_FAILED, "sign in to TIDAL again"))
}

/// A playlist's id: TIDAL's uuid (hex and dashes).
fn uuid(id: &str) -> Result<&str, SourceError> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(SourceError::bad_request("bad TIDAL playlist id"));
    }
    Ok(id)
}

/// A picture id (`ab12-…`) at `size`.
fn picture(id: Option<&str>, size: &str) -> Option<String> {
    let id = id.filter(|i| !i.is_empty() && i.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))?;
    Some(format!(
        "https://resources.tidal.com/images/{}/{size}.jpg",
        id.replace('-', "/")
    ))
}

/// A playlist as a hit (`playlist:<uuid>`, kind `playlist`), its maker as the creator.
pub fn playlist_hit(p: &Value) -> Option<SourceHit> {
    let id = p["uuid"].as_str().filter(|u| uuid(u).is_ok())?;
    Some(SourceHit {
        id: format!("playlist:{id}"),
        title: p["title"].as_str()?.to_string(),
        creator: p["creator"]["name"]
            .as_str()
            .filter(|n| !n.is_empty())
            .map(str::to_string),
        year: None,
        downloads: p["numberOfTracks"].as_u64(),
        image: picture(p["squareImage"].as_str(), "640x640")
            .or_else(|| picture(p["image"].as_str(), "640x428")),
        kind: "playlist".into(),
        duration_ms: p["duration"].as_u64().map(|d| d * 1000),
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: None,
        album: None,
        album_url: None,
        url: page_url("playlist", id),
    })
}

/// The hits of one favourites (or playlists) answer: `items[].item` (or `.playlist`).
pub fn page_of(kind: Kind, v: &Value, offset: u32, limit: u32) -> Page {
    let raw = v["items"].as_array().cloned().unwrap_or_default();
    let items: Vec<SourceHit> = raw
        .iter()
        .filter_map(|e| match kind {
            Kind::Tracks => {
                let t = &e["item"];
                (t["streamReady"].as_bool() != Some(false) && t["allowStreaming"].as_bool() != Some(false))
                    .then(|| track_hit(t))
                    .flatten()
            }
            Kind::Albums => album_hit(&e["item"]),
            Kind::Artists => artist_hit(&e["item"]),
            Kind::Playlists => playlist_hit(&e["playlist"]),
            Kind::New => None,
        })
        .collect();
    let total = v["totalNumberOfItems"].as_u64();
    Page {
        source: SOURCE_ID.into(),
        kind: kind.as_str().into(),
        next: next_offset(offset, raw.len(), limit, total),
        items,
        total,
    }
}

/// One page of the person's saved songs, albums, artists or playlists, newest first.
pub async fn page(
    http: &reqwest::Client,
    v1_base: &str,
    sess: &Session,
    kind: Kind,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<Page, SourceError> {
    let uid = user_of(sess)?;
    let (offset, limit) = bounds(offset, limit);
    if kind == Kind::New {
        return new_releases(http, v1_base, sess, limit).await;
    }
    let path = match kind {
        Kind::Playlists => format!("/users/{uid}/playlistsAndFavoritePlaylists"),
        k => format!("/users/{uid}/favorites/{}", k.as_str()),
    };
    let v = get(
        http,
        v1_base,
        sess,
        &path,
        &[
            ("limit", limit.to_string()),
            ("offset", offset.to_string()),
            ("order", "DATE".into()),
            ("orderDirection", "DESC".into()),
        ],
    )
    .await?;
    Ok(page_of(kind, &v, offset, limit))
}

/// Albums of the artists the person saved, released lately ([`crate::library::NEW_DAYS`]), newest
/// first: their saved artists (newest saved first, [`crate::library::NEW_ARTISTS`]), then each
/// one's albums and EPs and singles.
pub async fn new_releases(
    http: &reqwest::Client,
    v1_base: &str,
    sess: &Session,
    limit: u32,
) -> Result<Page, SourceError> {
    let uid = user_of(sess)?;
    let artists = get(
        http,
        v1_base,
        sess,
        &format!("/users/{uid}/favorites/artists"),
        &[
            ("limit", crate::library::NEW_ARTISTS.to_string()),
            ("offset", "0".into()),
            ("order", "DATE".into()),
            ("orderDirection", "DESC".into()),
        ],
    )
    .await?;
    let ids: Vec<String> = artists["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| artist_hit(&e["item"]))
        .filter_map(|h| h.id.strip_prefix("artist:").map(str::to_string))
        .collect();
    let mut releases = Vec::new();
    for id in ids {
        for filter in ["ALBUMS", "EPSANDSINGLES"] {
            // (one artist TIDAL won't list is skipped, not the row)
            let Ok(v) = get(
                http,
                v1_base,
                sess,
                &format!("/artists/{id}/albums"),
                &[
                    ("limit", crate::library::NEW_PER_ARTIST.to_string()),
                    ("offset", "0".into()),
                    ("filter", filter.into()),
                ],
            )
            .await
            else {
                continue;
            };
            releases.extend(dated_albums(&v));
        }
    }
    Ok(Page {
        source: SOURCE_ID.into(),
        kind: Kind::New.as_str().into(),
        items: crate::library::newest(releases, crate::library::today(), limit as usize),
        total: None,
        next: None,
    })
}

/// The albums of an `/artists/{id}/albums` answer with their release day.
pub fn dated_albums(v: &Value) -> Vec<(SourceHit, i64)> {
    v["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| {
            let day = crate::library::day_of(a["releaseDate"].as_str()?)?;
            Some((album_hit(a)?, day))
        })
        .collect()
}

/// Discover with a full-tracks session: the newest saved songs' radios, nothing saved.
pub async fn discover(
    http: &reqwest::Client,
    v1_base: &str,
    sess: &Session,
) -> Result<crate::library::Picks, SourceError> {
    // Every saved song (up to DISCOVER_KNOWN) is left out; the newest are the seeds
    let mut saved = page(
        http,
        v1_base,
        sess,
        Kind::Tracks,
        Some(0),
        Some(crate::library::PAGE),
    )
    .await?;
    let seeds_from = saved.items.clone();
    let mut known: std::collections::HashSet<String> =
        saved.items.iter().filter_map(|h| h.uri.clone()).collect();
    let mut cut = false;
    while let Some(next) = saved
        .next
        .filter(|n| (*n as usize) < crate::library::DISCOVER_KNOWN)
    {
        // (a page after the first TIDAL doesn't answer, busy or rate-limited: Discover from what
        // came, rather than none)
        saved = match page(
            http,
            v1_base,
            sess,
            Kind::Tracks,
            Some(next),
            Some(crate::library::PAGE),
        )
        .await
        {
            Ok(p) => p,
            Err(e) => {
                tracing::info!(
                    read = known.len(),
                    "TIDAL saved songs: a later page did not answer ({e}); going on with what came"
                );
                cut = true;
                break;
            }
        };
        known.extend(saved.items.iter().filter_map(|h| h.uri.clone()));
    }
    let mut seeds = Vec::new();
    for h in seeds_from.iter().take(crate::library::DISCOVER_SEEDS) {
        let Some(id) = h.id.strip_prefix("track:") else {
            continue;
        };
        // (one seed TIDAL won't answer for is skipped)
        if let Ok(hits) = track_radio(http, v1_base, sess, id, 15).await {
            seeds.push((h.title.clone(), hits));
        }
    }
    let mut picks = crate::library::mix(SOURCE_ID, seeds, &known, crate::library::DISCOVER_PICKS);
    picks.partial = cut;
    Ok(picks)
}

/// TIDAL's radio for a track (python-tidal's `Track.get_track_radio`): songs in its vein.
pub async fn track_radio(
    http: &reqwest::Client,
    v1_base: &str,
    sess: &Session,
    id: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SourceError::bad_request("bad TIDAL track id"));
    }
    let v = get(
        http,
        v1_base,
        sess,
        &format!("/tracks/{id}/radio"),
        &[("limit", limit.clamp(1, 100).to_string()), ("offset", "0".into())],
    )
    .await?;
    Ok(radio_hits(&v))
}

/// The songs of a `/tracks/{id}/radio` answer that TIDAL streams.
pub fn radio_hits(v: &Value) -> Vec<SourceHit> {
    v["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["streamReady"].as_bool() != Some(false) && t["allowStreaming"].as_bool() != Some(false))
        .filter_map(track_hit)
        .collect()
}

/// A playlist's songs as an item (`playlist:<uuid>`).
pub async fn playlist(
    http: &reqwest::Client,
    v1_base: &str,
    sess: &Session,
    id: &str,
) -> Result<SourceItem, SourceError> {
    let pid = uuid(id)?;
    let p = get(http, v1_base, sess, &format!("/playlists/{pid}"), &[]).await?;
    let mut tracks: Vec<Value> = Vec::new();
    for _ in 0..PLAYLIST_PAGES {
        let t = get(
            http,
            v1_base,
            sess,
            &format!("/playlists/{pid}/items"),
            &[
                ("limit", PLAYLIST_TRACKS.to_string()),
                ("offset", tracks.len().to_string()),
            ],
        )
        .await?;
        let page = t["items"].as_array().cloned().unwrap_or_default();
        let total = t["totalNumberOfItems"].as_u64().unwrap_or(0) as usize;
        let empty = page.is_empty();
        tracks.extend(page);
        if empty || tracks.len() >= total {
            break;
        }
    }
    Ok(playlist_item(pid, &p, &tracks))
}

/// A playlist item from its `/playlists/{uuid}` answer and its entries (`{type, item}`; only
/// songs TIDAL streams are kept: a video is not).
pub fn playlist_item(pid: &str, p: &Value, entries: &[Value]) -> SourceItem {
    let hit = playlist_hit(p);
    SourceItem {
        source: SOURCE_ID.into(),
        id: format!("playlist:{pid}"),
        title: p["title"].as_str().unwrap_or_default().to_string(),
        creator: hit.as_ref().and_then(|h| h.creator.clone()),
        year: None,
        description: p["description"]
            .as_str()
            .filter(|d| !d.is_empty())
            .map(str::to_string),
        licence: None,
        image: hit.and_then(|h| h.image),
        url: page_url("playlist", pid),
        tracks: entries
            .iter()
            .filter(|e| e["type"].as_str().is_none_or(|t| t == "track"))
            .map(|e| &e["item"])
            .filter(|t| {
                t["streamReady"].as_bool() != Some(false) && t["allowStreaming"].as_bool() != Some(false)
            })
            .filter_map(super::catalog::playlist_track)
            .collect(),
        library_album_id: None,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn track(id: u64, title: &str) -> Value {
        json!({"id": id, "title": title, "duration": 200, "artists": [{"name": "Nils Frahm"}],
               "album": {"title": "Spaces", "cover": "ab12-cd34", "releaseDate": "2013-11-15"},
               "audioQuality": "LOSSLESS"})
    }

    #[test]
    fn saved_songs_read_as_playable_hits_newest_first_with_the_next_page() {
        let v = json!({"limit": 2, "offset": 0, "totalNumberOfItems": 3, "items": [
            {"created": "2026-12-01", "item": track(11, "Says")},
            {"created": "2026-11-01", "item": {"id": 12, "title": "Gone", "streamReady": false}}]});
        let p = page_of(Kind::Tracks, &v, 0, 2);
        assert_eq!(p.items.len(), 1, "a song TIDAL won't stream is left out");
        assert_eq!(p.items[0].id, "track:11");
        assert_eq!(p.items[0].uri.as_deref(), Some("tidal:track:11"));
        assert!(p.items[0]
            .image
            .as_deref()
            .unwrap()
            .starts_with("https://resources.tidal.com/images/ab12/cd34/"));
        assert_eq!((p.total, p.next), (Some(3), Some(2)));
        assert_eq!(p.kind, "tracks");
    }

    #[test]
    fn playlists_read_with_their_maker_and_cover() {
        let v = json!({"totalNumberOfItems": 1, "items": [{"type": "USER_PLAYLIST", "playlist": {
            "uuid": "0f1e2d3c-aaaa-bbbb-cccc-1234567890ab", "title": "Evening", "numberOfTracks": 12,
            "squareImage": "dead-beef", "creator": {"name": "Gil"}}}]});
        let p = page_of(Kind::Playlists, &v, 0, 50);
        assert_eq!(p.items[0].id, "playlist:0f1e2d3c-aaaa-bbbb-cccc-1234567890ab");
        assert_eq!(p.items[0].kind, "playlist");
        assert_eq!(p.items[0].creator.as_deref(), Some("Gil"));
        assert_eq!(p.items[0].downloads, Some(12));
        assert_eq!(p.next, None);
        // A uuid that isn't one is not a playlist anyone can open
        let bad = json!({"items": [{"playlist": {"uuid": "../../x", "title": "Bad"}}]});
        assert!(page_of(Kind::Playlists, &bad, 0, 50).items.is_empty());
    }

    #[test]
    fn an_artists_albums_read_with_their_day() {
        let v = json!({"items": [{"id": 7, "title": "New", "releaseDate": "2026-12-01", "cover": "ab-cd"},
                                 {"id": 8, "title": "Undated"}]});
        let got = dated_albums(&v);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0.id, "album:7");
        assert_eq!(Some(got[0].1), crate::library::day_of("2026-12-01"));
    }

    #[test]
    fn a_tracks_radio_reads_as_playable_songs() {
        let v = json!({"items": [track(5, "Near"), {"id": 6, "title": "Gone", "streamReady": false}]});
        let got = radio_hits(&v);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].uri.as_deref(), Some("tidal:track:5"));
    }

    #[test]
    fn a_playlist_keeps_only_its_songs() {
        let p = json!({"uuid": "abcd-12", "title": "Evening", "description": "", "squareImage": "dead-beef"});
        let t1 = json!({"id": 1, "title": "Says", "duration": 200, "streamReady": true, "allowStreaming": true, "artist": {"name": "Nils Frahm"}, "album": {"id": 901, "title": "Spaces", "cover": "11111111-2222-3333-4444-555555555555"}});
        let entries = vec![
            json!({"type": "track", "item": t1}),
            json!({"type": "video", "item": {"id": 2, "title": "A video"}}),
            json!({"type": "track", "item": {"id": 3, "title": "Gone", "allowStreaming": false}}),
        ];
        let it = playlist_item("abcd-12", &p, &entries);
        assert_eq!(it.id, "playlist:abcd-12");
        assert_eq!(it.tracks.len(), 1);
        assert_eq!(it.tracks[0].url, "tidal:track:1");
        assert_eq!(it.tracks[0].album.as_deref(), Some("Spaces"));
        assert_eq!(
            it.tracks[0].album_url.as_deref(),
            Some("https://tidal.com/browse/album/901")
        );
        assert!(it.tracks[0]
            .image
            .as_deref()
            .is_some_and(|u| u.contains("11111111")));
        assert_eq!(it.description, None);
        assert!(uuid("abcd/../x").is_err());
    }

    /// Discover with full tracks: a saved-songs page after the first that TIDAL doesn't answer
    /// ends the read with what came (Discover from it), rather than failing the whole row.
    #[tokio::test]
    async fn discover_goes_on_with_what_came_when_a_later_saved_page_fails() {
        use axum::extract::Query;
        use axum::routing::get;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new()
            .route(
                "/users/{uid}/favorites/tracks",
                get(
                    |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                        if q.get("offset").map(String::as_str) != Some("0") {
                            return (
                                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                                axum::Json(json!({"userMessage": "busy"})),
                            );
                        }
                        (
                            axum::http::StatusCode::OK,
                            axum::Json(json!({"limit": 50, "offset": 0, "totalNumberOfItems": 120,
                            "items": [{"created": "2026-12-01", "item": track(11, "Says")}]})),
                        )
                    },
                ),
            )
            .route(
                "/tracks/{id}/radio",
                get(|| async { axum::Json(json!({"items": [track(11, "Says"), track(21, "Near")]})) }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let sess = Session {
            access_token: "t".into(),
            user_id: Some("5".into()),
            country: "DE".into(),
            ..Default::default()
        };
        let picks = discover(&reqwest::Client::new(), &base, &sess).await.unwrap();
        let uris: Vec<&str> = picks.items.iter().filter_map(|h| h.uri.as_deref()).collect();
        assert_eq!(
            uris,
            ["tidal:track:21"],
            "the saved song left out, the rest picked"
        );
        assert!(
            picks.partial,
            "read from part of the saved songs: not for the week"
        );
    }
}
