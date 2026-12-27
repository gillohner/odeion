//! The person's own Qobuz music (the calls qobuz-dl and streamrip make with the same session):
//! the songs, albums and artists they saved (`favorite/getUserFavorites`), their playlists
//! (`playlist/getUserPlaylists`) and one playlist's songs (`playlist/get`).

use super::{album_hit, artist_hit, get_json, page_url, source_track, track_hit, App, CallError, SOURCE_ID};
use crate::library::{bounds, next_offset, Kind, Page};
use crate::types::*;
use crate::SourceError;
use serde_json::Value;

/// The most songs of one playlist read.
const PLAYLIST_TRACKS: u32 = 500;

/// A playlist as a hit (`playlist:<id>`, kind `playlist`).
pub fn playlist_hit(p: &Value) -> Option<SourceHit> {
    let id = p["id"]
        .as_u64()
        .map(|n| n.to_string())
        .or_else(|| p["id"].as_str().map(str::to_string))
        .filter(|i| !i.is_empty() && i.len() <= 20 && i.bytes().all(|b| b.is_ascii_digit()))?;
    let image = ["image_rectangle", "images300", "images150", "images"]
        .iter()
        .find_map(|k| p[*k].as_array().and_then(|a| a.first()).and_then(Value::as_str))
        .filter(|u| u.starts_with("https://"))
        .map(str::to_string);
    Some(SourceHit {
        id: format!("playlist:{id}"),
        title: p["name"].as_str()?.to_string(),
        creator: p["owner"]["name"]
            .as_str()
            .filter(|n| !n.is_empty())
            .map(str::to_string),
        year: None,
        downloads: p["tracks_count"].as_u64(),
        image,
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
        url: page_url("playlist", &id),
    })
}

/// The hits of one favourites or playlists answer (`{tracks|albums|artists|playlists: {items,
/// total}}`).
pub fn page_of(kind: Kind, v: &Value, offset: u32, limit: u32) -> Page {
    let list = &v[kind.as_str()];
    let raw = list["items"].as_array().cloned().unwrap_or_default();
    let items: Vec<SourceHit> = raw
        .iter()
        .filter_map(|e| match kind {
            Kind::Tracks => (e["streamable"].as_bool() != Some(false))
                .then(|| track_hit(e))
                .flatten(),
            Kind::Albums => album_hit(e),
            Kind::Artists => artist_hit(e),
            Kind::Playlists => playlist_hit(e),
            Kind::New => None,
        })
        .collect();
    let total = list["total"].as_u64();
    Page {
        source: SOURCE_ID.into(),
        kind: kind.as_str().into(),
        next: next_offset(offset, raw.len(), limit, total),
        items,
        total,
    }
}

/// One page of the person's saved songs, albums, artists or playlists.
pub async fn page(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    kind: Kind,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<Page, CallError> {
    let (offset, limit) = bounds(offset, limit);
    if kind == Kind::New {
        return new_releases(http, app, token, limit).await;
    }
    let v = match kind {
        Kind::Playlists => {
            get_json(
                http,
                app,
                token,
                "playlist/getUserPlaylists",
                &[("limit", limit.to_string()), ("offset", offset.to_string())],
            )
            .await?
        }
        k => {
            get_json(
                http,
                app,
                token,
                "favorite/getUserFavorites",
                &[
                    ("type", k.as_str().to_string()),
                    ("limit", limit.to_string()),
                    ("offset", offset.to_string()),
                ],
            )
            .await?
        }
    };
    Ok(page_of(kind, &v, offset, limit))
}

/// Albums of the artists the person saved, released lately, newest first.
pub async fn new_releases(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    limit: u32,
) -> Result<Page, CallError> {
    let v = get_json(
        http,
        app,
        token,
        "favorite/getUserFavorites",
        &[
            ("type", "artists".into()),
            ("limit", crate::library::NEW_ARTISTS.to_string()),
            ("offset", "0".into()),
        ],
    )
    .await?;
    let ids: Vec<String> = v["artists"]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a["id"].as_u64().map(|n| n.to_string()))
        .collect();
    let mut releases = Vec::new();
    for id in ids {
        // (one artist Qobuz won't list is skipped, not the row)
        let Ok(a) = get_json(
            http,
            app,
            token,
            "artist/get",
            &[
                ("artist_id", id),
                ("extra", "albums".into()),
                ("limit", crate::library::NEW_PER_ARTIST.to_string()),
            ],
        )
        .await
        else {
            continue;
        };
        releases.extend(dated_albums(&a));
    }
    Ok(Page {
        source: SOURCE_ID.into(),
        kind: Kind::New.as_str().into(),
        items: crate::library::newest(releases, crate::library::today(), limit as usize),
        total: None,
        next: None,
    })
}

/// The albums of an `artist/get?extra=albums` answer with their release day (`release_date_original`
/// `YYYY-MM-DD`, else `released_at` in seconds).
pub fn dated_albums(a: &Value) -> Vec<(SourceHit, i64)> {
    a["albums"]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|al| {
            let day = al["release_date_original"]
                .as_str()
                .and_then(crate::library::day_of)
                .or_else(|| al["released_at"].as_i64().map(|s| s.div_euclid(86_400)))?;
            Some((album_hit(al)?, day))
        })
        .collect()
}

/// A playlist's songs as an item (`playlist:<id>`).
pub async fn playlist(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    id: &str,
) -> Result<SourceItem, CallError> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SourceError::bad_request("bad Qobuz playlist id").into());
    }
    let v = get_json(
        http,
        app,
        token,
        "playlist/get",
        &[
            ("playlist_id", id.to_string()),
            ("extra", "tracks".into()),
            ("limit", PLAYLIST_TRACKS.to_string()),
            ("offset", "0".into()),
        ],
    )
    .await?;
    Ok(playlist_item(id, &v))
}

/// A playlist item from its `playlist/get` answer (each song with its own album).
pub fn playlist_item(id: &str, v: &Value) -> SourceItem {
    let hit = playlist_hit(v);
    SourceItem {
        source: SOURCE_ID.into(),
        id: format!("playlist:{id}"),
        title: v["name"].as_str().unwrap_or_default().to_string(),
        creator: hit.as_ref().and_then(|h| h.creator.clone()),
        year: None,
        description: v["description"]
            .as_str()
            .filter(|d| !d.is_empty())
            .map(str::to_string),
        licence: None,
        image: hit.and_then(|h| h.image),
        url: page_url("playlist", id),
        tracks: v["tracks"]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| t["streamable"].as_bool() != Some(false))
            .filter_map(|t| source_track(t, &t["album"]))
            .collect(),
        library_album_id: None,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn track(id: u64) -> Value {
        json!({"id": id, "title": "Says", "duration": 200, "performer": {"name": "Nils Frahm"},
               "album": {"id": "0060", "title": "Spaces", "image": {"large": "https://static.qobuz.com/a.jpg"}}})
    }

    #[test]
    fn saved_songs_and_albums_read_as_hits_with_the_next_page() {
        let v = json!({"tracks": {"offset": 0, "limit": 2, "total": 5, "items": [track(1), {"id": 2, "title": "x", "streamable": false}]}});
        let p = page_of(Kind::Tracks, &v, 0, 2);
        assert_eq!(p.items.len(), 1);
        assert_eq!(p.items[0].uri.as_deref(), Some("qobuz:track:1"));
        assert_eq!((p.total, p.next), (Some(5), Some(2)));
        let v = json!({"albums": {"total": 1, "items": [{"id": "0060", "title": "Spaces", "artist": {"name": "Nils Frahm"}}]}});
        let p = page_of(Kind::Albums, &v, 0, 50);
        assert_eq!(p.items[0].id, "album:0060");
        assert_eq!(p.next, None);
    }

    #[test]
    fn an_artists_albums_read_with_their_day() {
        let a = json!({"albums": {"items": [{"id": "0061", "title": "New", "release_date_original": "2026-12-01"},
                                            {"id": "0062", "title": "By seconds", "released_at": 86_400},
                                            {"id": "0063", "title": "Undated"}]}});
        let got = dated_albums(&a);
        assert_eq!(
            got.iter().map(|(h, d)| (h.id.as_str(), *d)).collect::<Vec<_>>(),
            [
                ("album:0061", crate::library::day_of("2026-12-01").unwrap()),
                ("album:0062", 1)
            ]
        );
    }

    #[test]
    fn a_playlist_reads_with_its_songs() {
        let v = json!({"id": 77, "name": "Evening", "tracks_count": 2, "owner": {"name": "Gil"},
            "images300": ["https://static.qobuz.com/p.jpg"],
            "tracks": {"items": [track(1), {"id": 2, "title": "Gone", "streamable": false, "album": {}}]}});
        let it = playlist_item("77", &v);
        assert_eq!(it.id, "playlist:77");
        assert_eq!(it.tracks.len(), 1);
        assert_eq!(it.tracks[0].album.as_deref(), Some("Spaces"));
        assert_eq!(
            it.tracks[0].album_url.as_deref(),
            Some("https://open.qobuz.com/album/0060")
        );
        assert_eq!(
            it.tracks[0].image.as_deref(),
            Some("https://static.qobuz.com/a.jpg")
        );
        assert_eq!(it.image.as_deref(), Some("https://static.qobuz.com/p.jpg"));
        let h = playlist_hit(&v).unwrap();
        assert_eq!((h.kind.as_str(), h.downloads), ("playlist", Some(2)));
        assert!(playlist_hit(&json!({"id": "1/../2", "name": "x"})).is_none());
    }
}
