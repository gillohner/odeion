//! Your Jellyfin (or Emby) server as a source, shared between `pm-api` (node) and `pm-offline`
//! (phone mode).

use crate::media_server::{
    capped_json_small, capped_json_with, clean_server_url, random_token, valid_header_token, CAP_COLLECTION,
    CAP_LIST, CAP_SMALL,
};
use crate::opensubsonic::{ImportedPlaylist, SubsonicPlaylist};
use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::SourceError;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SOURCE_ID: &str = "jellyfin";
pub const TRACK_URI_PREFIX: &str = "jellyfin:track:";
pub const SETTING: &str = "jellyfin.server";
const CLIENT: &str = "Odeion";
const DEVICE: &str = "pubky-music-node";
const FIELDS: &str = "ProviderIds,MediaSources";

/// The signed-in server. `Debug` never shows the token.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Server {
    pub url: String,
    pub user_id: String,
    pub user_name: String,
    pub token: String,
    /// Random per client device, as Jellyfin asks of each client device.
    pub device_id: String,
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    /// `Jellyfin Server`, or Emby's product name.
    #[serde(default)]
    pub product: Option<String>,
}

impl std::fmt::Debug for Server {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Server")
            .field("url", &self.url)
            .field("user_name", &self.user_name)
            .field("token", &"<set>")
            .finish()
    }
}

/// The signed-in Jellyfin as the UI sees it: never the token.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JellyfinView {
    pub connected: bool,
    pub url: Option<String>,
    pub user: Option<String>,
    pub server_name: Option<String>,
    pub version: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct JellyfinSignIn {
    pub url: String,
    pub user: String,
    #[serde(default)]
    pub password: String,
}

pub fn track_uri(id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{id}")
}

fn upstream(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("Jellyfin: {e}"))
}

/// Jellyfin ids are 32 hex digits (with or without dashes).
pub fn valid_id(id: &str) -> Result<&str, SourceError> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(SourceError::bad_request("bad Jellyfin id"));
    }
    Ok(id)
}

pub fn auth_header(device_id: &str, token: Option<&str>) -> String {
    let mut h = format!(
        "MediaBrowser Client=\"{CLIENT}\", Device=\"{DEVICE}\", DeviceId=\"{device_id}\", Version=\"{}\"",
        env!("CARGO_PKG_VERSION")
    );
    if let Some(t) = token {
        h.push_str(&format!(", Token=\"{t}\""));
    }
    h
}

pub async fn get_capped(
    http: &reqwest::Client,
    srv: &Server,
    path: &str,
    query: &[(&str, &str)],
    max_bytes: usize,
) -> Result<Value, SourceError> {
    let resp = http
        .get(format!("{}{path}", srv.url.trim_end_matches('/')))
        .header(
            reqwest::header::AUTHORIZATION,
            auth_header(&srv.device_id, Some(&srv.token)),
        )
        .query(query)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    match resp.status() {
        st if st.is_success() => capped_json_with(resp, max_bytes).await.map_err(upstream),
        StatusCode::UNAUTHORIZED => Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "Jellyfin no longer accepts this sign-in: sign in again (Settings › Music services)",
        )),
        StatusCode::NOT_FOUND => Err(SourceError::not_found("Jellyfin has no such item")),
        st => Err(upstream(format!("{path} answered {st}"))),
    }
}

pub async fn get(
    http: &reqwest::Client,
    srv: &Server,
    path: &str,
    query: &[(&str, &str)],
) -> Result<Value, SourceError> {
    get_capped(http, srv, path, query, CAP_LIST).await
}

pub fn cover_path(id: &str) -> Option<String> {
    valid_id(id)
        .ok()
        .map(|v| format!("/v1/sources/jellyfin/cover/{v}"))
}

pub fn upstream_cover_url(srv: &Server, id: &str) -> String {
    format!(
        "{}/Items/{id}/Images/Primary?maxHeight=600",
        srv.url.trim_end_matches('/')
    )
}

pub fn stream_url(srv: &Server, id: &str) -> String {
    format!("{}/Audio/{id}/stream?static=true", srv.url.trim_end_matches('/'))
}

fn str_of(v: &Value, k: &str) -> Option<String> {
    v[k].as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

/// A song's canonical identity: its MusicBrainz recording (`MusicBrainzTrack` is a release
/// track, not a recording, so it is not used).
pub fn canonical_song(v: &Value) -> Option<pm_model::MusicUri> {
    let m = v["ProviderIds"]["MusicBrainzRecording"].as_str()?;
    pm_model::Mbid::parse(m).ok().map(pm_model::MusicUri::recording)
}

fn artist_of(v: &Value) -> Option<String> {
    v["Artists"]
        .as_array()
        .filter(|a| !a.is_empty())
        .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))
        .or_else(|| str_of(v, "AlbumArtist"))
}

fn duration_ms(v: &Value) -> Option<u64> {
    v["RunTimeTicks"].as_u64().map(|t| t / 10_000)
}

/// The item's own picture, else its album's.
fn image_of(v: &Value) -> Option<String> {
    if v["ImageTags"]["Primary"].is_string() {
        return str_of(v, "Id").and_then(|id| cover_path(&id));
    }
    if v["AlbumPrimaryImageTag"].is_string() {
        return str_of(v, "AlbumId").and_then(|id| cover_path(&id));
    }
    None
}

pub fn hit(v: &Value) -> Option<SourceHit> {
    let raw_id = str_of(v, "Id")?;
    let id = valid_id(&raw_id).ok()?.to_string();
    let kind = match v["Type"].as_str()? {
        "Audio" => "track",
        "MusicAlbum" => "album",
        _ => return None,
    };
    Some(SourceHit {
        id: format!("{kind}:{id}"),
        title: str_of(v, "Name")?,
        creator: if kind == "album" {
            str_of(v, "AlbumArtist").or_else(|| artist_of(v))
        } else {
            artist_of(v)
        },
        year: v["ProductionYear"].as_i64().map(|y| y as i32),
        downloads: v["UserData"]["PlayCount"].as_u64(),
        image: image_of(v),
        kind: kind.into(),
        duration_ms: duration_ms(v),
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: (kind == "track").then(|| track_uri(&id)),
        album: (kind == "track").then(|| str_of(v, "Album")).flatten(),
        album_url: None,
        url: match kind {
            "track" => canonical_song(v).map(|u| u.to_url()).unwrap_or_default(),
            _ => v["ProviderIds"]["MusicBrainzAlbum"]
                .as_str()
                .and_then(|m| pm_model::Mbid::parse(m).ok())
                .map(|mbid| pm_model::MusicUri::Release { mbid }.to_url())
                .unwrap_or_default(),
        },
    })
}

pub fn source_track(v: &Value, n: u32) -> Option<SourceTrack> {
    let raw_id = str_of(v, "Id")?;
    let id = valid_id(&raw_id).ok()?.to_string();
    let src = &v["MediaSources"][0];
    let fmt = match (src["Container"].as_str(), src["Bitrate"].as_u64()) {
        (Some(c), Some(b)) => format!("{} {} kbps (Jellyfin)", c.to_uppercase(), b / 1000),
        (Some(c), None) => format!("{} (Jellyfin)", c.to_uppercase()),
        _ => "Jellyfin".into(),
    };
    Some(SourceTrack {
        title: str_of(v, "Name")?,
        track_no: v["IndexNumber"].as_u64().map(|t| t as u32).or(Some(n)),
        disc_no: v["ParentIndexNumber"].as_u64().map(|d| d as u32),
        duration_ms: duration_ms(v),
        format: fmt,
        url: track_uri(&id),
        artist: artist_of(v),
        image: image_of(v),
        album: str_of(v, "Album"),
        album_url: None,
    })
}

pub fn view(srv: Option<&Server>) -> JellyfinView {
    JellyfinView {
        connected: srv.is_some(),
        url: srv.map(|v| v.url.clone()),
        user: srv.map(|v| v.user_name.clone()),
        server_name: srv.and_then(|v| v.server_name.clone()),
        version: srv.and_then(|v| v.version.clone()),
    }
}

pub async fn search(
    http: &reqwest::Client,
    srv: &Server,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    let cap = limit.clamp(1, 100);
    let n = cap.to_string();
    let v = get(
        http,
        srv,
        "/Items",
        &[
            ("userId", srv.user_id.as_str()),
            ("searchTerm", term),
            ("IncludeItemTypes", "MusicAlbum,Audio"),
            ("Recursive", "true"),
            ("Limit", &n),
            ("Fields", FIELDS),
        ],
    )
    .await?;
    let mut out: Vec<SourceHit> = v["Items"]
        .as_array()
        .map(|a| a.iter().take(cap as usize * 2).filter_map(hit).collect())
        .unwrap_or_default();
    out.sort_by_key(|h| h.kind != "album");
    out.truncate(cap as usize * 2);
    Ok(out)
}

const MAX_ALBUM_TRACKS: usize = 500;
const MAX_PLAYLIST_IMPORT: usize = 1000;

pub async fn item(http: &reqwest::Client, srv: &Server, id: &str) -> Result<SourceItem, SourceError> {
    let (kind, raw) = id.split_once(':').unwrap_or(("track", id));
    let raw = valid_id(raw)?;
    let it = get_capped(
        http,
        srv,
        &format!("/Items/{raw}"),
        &[("userId", srv.user_id.as_str()), ("Fields", FIELDS)],
        CAP_SMALL,
    )
    .await?;
    match kind {
        "album" => {
            let v = get(
                http,
                srv,
                "/Items",
                &[
                    ("userId", srv.user_id.as_str()),
                    ("ParentId", raw),
                    ("IncludeItemTypes", "Audio"),
                    ("SortBy", "ParentIndexNumber,IndexNumber,SortName"),
                    ("Limit", "500"),
                    ("Fields", FIELDS),
                ],
            )
            .await?;
            let raw_list = v["Items"].as_array();
            let raw_len = raw_list.map_or(0, Vec::len);
            let declared = v["TotalRecordCount"]
                .as_u64()
                .or_else(|| it["ChildCount"].as_u64())
                .map(|n| n as usize)
                .unwrap_or(raw_len)
                .max(raw_len);
            let tracks = raw_list
                .map(|l| {
                    l.iter()
                        .take(MAX_ALBUM_TRACKS)
                        .enumerate()
                        .filter_map(|(i, t)| source_track(t, i as u32 + 1))
                        .collect()
                })
                .unwrap_or_default();
            let truncated = declared > raw_len.min(MAX_ALBUM_TRACKS);
            Ok(SourceItem {
                source: SOURCE_ID.into(),
                id: format!("album:{raw}"),
                title: str_of(&it, "Name").unwrap_or_else(|| "Untitled".into()),
                creator: str_of(&it, "AlbumArtist").or_else(|| artist_of(&it)),
                year: it["ProductionYear"].as_i64().map(|y| y as i32),
                description: None,
                licence: None,
                image: image_of(&it),
                url: String::new(),
                tracks,
                library_album_id: None,
                truncated,
                total_tracks: truncated.then_some(declared),
            })
        }
        "track" => Ok(SourceItem {
            source: SOURCE_ID.into(),
            id: format!("track:{raw}"),
            title: str_of(&it, "Album")
                .or_else(|| str_of(&it, "Name"))
                .unwrap_or_else(|| "Untitled".into()),
            creator: artist_of(&it),
            year: it["ProductionYear"].as_i64().map(|y| y as i32),
            description: None,
            licence: None,
            image: image_of(&it),
            url: canonical_song(&it).map(|u| u.to_url()).unwrap_or_default(),
            tracks: source_track(&it, 1).into_iter().collect(),
            library_album_id: None,
            ..Default::default()
        }),
        _ => Err(SourceError::bad_request(
            "Jellyfin items are track:<id> or album:<id>",
        )),
    }
}

/// Validates a persisted or vault-loaded [`Server`].
pub fn validate_server(srv: &Server) -> Result<(), SourceError> {
    clean_server_url(&srv.url, false)?;
    valid_header_token(&srv.token, "bad Jellyfin token")?;
    valid_header_token(&srv.device_id, "bad Jellyfin device id")?;
    Ok(())
}

pub async fn sign_in(
    http: &reqwest::Client,
    form: JellyfinSignIn,
    existing_device_id: Option<&str>,
) -> Result<Server, SourceError> {
    sign_in_with_local_client(
        http,
        form,
        existing_device_id,
        crate::media_server::local_async_client(),
    )
    .await
}

pub async fn sign_in_with_local_client(
    http: &reqwest::Client,
    form: JellyfinSignIn,
    existing_device_id: Option<&str>,
    local_http: reqwest::Client,
) -> Result<Server, SourceError> {
    let url = clean_server_url(&form.url, false)?;
    if form.user.trim().is_empty() {
        return Err(SourceError::bad_request("a user name is required"));
    }
    let client = if url.starts_with("http://") {
        local_http
    } else {
        http.clone()
    };
    let device_id = existing_device_id
        .and_then(|d| {
            valid_header_token(d, "bad Jellyfin device id")
                .ok()
                .map(str::to_string)
        })
        .unwrap_or_else(|| random_token(16));
    let info = client
        .get(format!("{url}/System/Info/Public"))
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    let info: Value = capped_json_small(info)
        .await
        .map_err(|_| upstream("this address does not answer like a Jellyfin or Emby server"))?;
    let resp = client
        .post(format!("{url}/Users/AuthenticateByName"))
        .header(reqwest::header::AUTHORIZATION, auth_header(&device_id, None))
        .json(&serde_json::json!({"Username": form.user.trim(), "Pw": form.password}))
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if resp.status() == StatusCode::UNAUTHORIZED {
        return Err(SourceError::new(
            StatusCode::UNAUTHORIZED,
            "Jellyfin refused this user name or password",
        ));
    }
    if !resp.status().is_success() {
        return Err(upstream(format!("sign-in answered {}", resp.status())));
    }
    let v: Value = capped_json_small(resp).await.map_err(upstream)?;
    let raw_token = str_of(&v, "AccessToken").ok_or_else(|| upstream("no access token in the answer"))?;
    let token = valid_header_token(&raw_token, "Jellyfin returned an invalid access token")?.to_string();
    Ok(Server {
        url,
        user_id: str_of(&v["User"], "Id").ok_or_else(|| upstream("no user id in the answer"))?,
        user_name: str_of(&v["User"], "Name").unwrap_or_else(|| form.user.trim().to_string()),
        token,
        device_id,
        server_name: str_of(&info, "ServerName"),
        version: str_of(&info, "Version"),
        product: str_of(&info, "ProductName"),
    })
}

pub async fn sign_out_upstream(http: &reqwest::Client, srv: &Server) {
    let _ = http
        .post(format!("{}/Sessions/Logout", srv.url.trim_end_matches('/')))
        .header(
            reqwest::header::AUTHORIZATION,
            auth_header(&srv.device_id, Some(&srv.token)),
        )
        .send()
        .await;
}

pub async fn playlists(http: &reqwest::Client, srv: &Server) -> Result<Vec<SubsonicPlaylist>, SourceError> {
    let v = get(
        http,
        srv,
        "/Items",
        &[
            ("userId", srv.user_id.as_str()),
            ("IncludeItemTypes", "Playlist"),
            ("Recursive", "true"),
            ("Limit", "200"),
            ("Fields", "ChildCount"),
        ],
    )
    .await?;
    Ok(v["Items"]
        .as_array()
        .map(|l| {
            l.iter()
                .take(200)
                .filter(|p| p["MediaType"].as_str().is_none_or(|m| m == "Audio"))
                .filter_map(|p| {
                    let id = str_of(p, "Id")?;
                    let id = valid_id(&id).ok()?.to_string();
                    Some(SubsonicPlaylist {
                        id,
                        name: str_of(p, "Name").unwrap_or_else(|| "Playlist".into()),
                        songs: p["ChildCount"].as_u64().unwrap_or(0) as usize,
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

pub async fn playlist_for_import(
    http: &reqwest::Client,
    srv: &Server,
    id: &str,
) -> Result<ImportedPlaylist, SourceError> {
    let id = valid_id(id)?;
    let head = get_capped(
        http,
        srv,
        &format!("/Items/{id}"),
        &[("userId", srv.user_id.as_str())],
        CAP_SMALL,
    )
    .await?;
    let v = get_capped(
        http,
        srv,
        &format!("/Playlists/{id}/Items"),
        &[
            ("userId", srv.user_id.as_str()),
            ("Limit", "1000"),
            ("Fields", FIELDS),
        ],
        CAP_COLLECTION,
    )
    .await?;
    let mut uris = Vec::new();
    let mut sources = Vec::new();
    let mut skipped = 0;
    let items = v.get("Items").and_then(Value::as_array);
    let items_len = items.map_or(0, Vec::len);
    let total = v["TotalRecordCount"]
        .as_u64()
        .or_else(|| head["ChildCount"].as_u64())
        .map(|n| n as usize)
        .unwrap_or(items_len)
        .max(items_len);
    let omitted = total.saturating_sub(items_len.min(MAX_PLAYLIST_IMPORT));
    if let Some(items) = items {
        for e in items.iter().take(MAX_PLAYLIST_IMPORT) {
            match canonical_song(e) {
                Some(u) => {
                    uris.push(u.to_url());
                    sources.push(str_of(e, "Id").and_then(|s| valid_id(&s).ok().map(track_uri)));
                }
                None => skipped += 1,
            }
        }
    }
    if uris.is_empty() {
        return Err(SourceError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "none of the playlist's songs has a MusicBrainz recording id in Jellyfin: tag the files (Picard) and refresh the library",
        ));
    }
    Ok(ImportedPlaylist {
        name: str_of(&head, "Name").unwrap_or_else(|| "Playlist".into()),
        description: str_of(&head, "Overview"),
        uris,
        sources,
        skipped,
        omitted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_map_and_never_carry_the_token() {
        let song = serde_json::json!({"Id": "0123456789abcdef0123456789abcdef", "Name": "Bohemian Rhapsody", "Type": "Audio",
            "Artists": ["Queen"], "Album": "A Night at the Opera", "AlbumId": "fedcba9876543210fedcba9876543210",
            "AlbumPrimaryImageTag": "x", "RunTimeTicks": 3_540_000_000u64, "ProductionYear": 1975, "IndexNumber": 11,
            "ProviderIds": {"MusicBrainzTrack": "00000000-0000-0000-0000-000000000000", "MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"},
            "MediaSources": [{"Container": "flac", "Bitrate": 1_000_000}]});
        let h = hit(&song).unwrap();
        assert_eq!(
            h.uri.as_deref(),
            Some("jellyfin:track:0123456789abcdef0123456789abcdef")
        );
        assert_eq!(
            h.url,
            "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69"
        );
        assert_eq!(h.duration_ms, Some(354_000));
        assert_eq!(
            h.image.as_deref(),
            Some("/v1/sources/jellyfin/cover/fedcba9876543210fedcba9876543210")
        );
        assert_eq!(h.album.as_deref(), Some("A Night at the Opera"));
        let t = source_track(&song, 1).unwrap();
        assert_eq!(
            (t.track_no, t.format.as_str()),
            (Some(11), "FLAC 1000 kbps (Jellyfin)")
        );
        let track_only = serde_json::json!({"Id": "a", "Name": "x", "Type": "Audio", "ProviderIds": {"MusicBrainzTrack": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}});
        assert!(
            canonical_song(&track_only).is_none(),
            "a release track id is not a recording"
        );
        assert!(hit(&serde_json::json!({"Id": "a", "Name": "Video", "Type": "Movie"})).is_none());
        let bad_alb = hit(&serde_json::json!({"Id": "0123456789abcdef0123456789abcdef", "Name": "Bad", "Type": "MusicAlbum", "ProviderIds": {"MusicBrainzAlbum": "../bad/id"}})).unwrap();
        assert!(
            bad_alb.url.is_empty(),
            "invalid MBID must not form URL: {}",
            bad_alb.url
        );
        let srv = Server {
            token: "T0KEN".into(),
            ..Default::default()
        };
        assert!(!format!("{srv:?}").contains("T0KEN"));
        assert!(valid_id("../etc").is_err());
    }

    #[tokio::test]
    async fn playlist_for_import_keeps_native_jellyfin_track_sources() {
        use axum::{routing::get, Router};
        let app = Router::new()
            .route(
                "/Items/0123456789abcdef0123456789abcdef",
                get(|| async move { serde_json::json!({"Id": "0123456789abcdef0123456789abcdef", "Name": "JF"}).to_string() }),
            )
            .route(
                "/Playlists/0123456789abcdef0123456789abcdef/Items",
                get(|| async move {
                    serde_json::json!({
                        "Items": [
                            {"Id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Name": "T1", "Type": "Audio", "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}},
                            {"Id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "Name": "T2", "Type": "Audio"}
                        ]
                    })
                    .to_string()
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let srv = Server {
            url: format!("http://127.0.0.1:{}", addr.port()),
            user_id: "u1".into(),
            user_name: "bob".into(),
            token: "tok".into(),
            device_id: "dev".into(),
            ..Default::default()
        };
        let pl = playlist_for_import(
            &crate::media_server::local_async_client(),
            &srv,
            "0123456789abcdef0123456789abcdef",
        )
        .await
        .unwrap();
        assert_eq!(
            pl.uris,
            vec!["https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69"]
        );
        assert_eq!(
            pl.sources,
            vec![Some(
                "jellyfin:track:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()
            )]
        );
        assert_eq!(pl.skipped, 1);
    }

    #[tokio::test]
    async fn playlist_import_1001_and_album_501_report_truncation_remainder() {
        use axum::{routing::get, Router};
        let pid = "0123456789abcdef0123456789abcdef";
        let aid = "fedcba9876543210fedcba9876543210";
        let app = Router::new()
            .route(
                "/Items/{id}",
                get(move |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    if id == aid {
                        serde_json::json!({"Id": id, "Name": "JF Box", "Type": "MusicAlbum", "ChildCount": 501}).to_string()
                    } else {
                        serde_json::json!({"Id": id, "Name": "JF Big", "ChildCount": 1001}).to_string()
                    }
                }),
            )
            .route(
                "/Playlists/{id}/Items",
                get(|| async move {
                    let items: Vec<Value> = (1..=1000)
                        .map(|i| serde_json::json!({"Id": format!("{i:032x}"), "Name": format!("T{i}"), "Type": "Audio", "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}}))
                        .collect();
                    serde_json::json!({ "Items": items, "TotalRecordCount": 1001 }).to_string()
                }),
            )
            .route(
                "/Items",
                get(|| async move {
                    let items: Vec<Value> = (1..=500)
                        .map(|i| serde_json::json!({"Id": format!("{i:032x}"), "Name": format!("A{i}"), "Type": "Audio"}))
                        .collect();
                    serde_json::json!({ "Items": items, "TotalRecordCount": 501 }).to_string()
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let srv = Server {
            url: format!("http://127.0.0.1:{}", addr.port()),
            user_id: "u1".into(),
            user_name: "bob".into(),
            token: "tok".into(),
            device_id: "dev".into(),
            ..Default::default()
        };
        let pl = playlist_for_import(&crate::media_server::local_async_client(), &srv, pid)
            .await
            .unwrap();
        assert_eq!(pl.uris.len(), 1000);
        assert_eq!(pl.omitted, 1);

        let alb = item(
            &crate::media_server::local_async_client(),
            &srv,
            &format!("album:{aid}"),
        )
        .await
        .unwrap();
        assert_eq!(alb.tracks.len(), 500);
        assert!(alb.truncated);
        assert_eq!(alb.total_tracks, Some(501));
    }
}
