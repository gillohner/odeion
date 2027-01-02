//! Deezer: the public catalogue API (`api.deezer.com`) needs no key for
//! search, albums, artists and 30‑second previews, and exposes ISRC/UPC, so
//! it is the cheapest way to show every release next to the library (Roon's
//! "Versions") before a service subscription exists. Full streams need a
//! Deezer partner agreement and are not attempted.

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::ApiError;
use axum::http::StatusCode;
use serde_json::Value;
use std::sync::{Arc, RwLock};

pub const SOURCE_ID: &str = "deezer";
/// Deezer plays previews of this length without a partner agreement.
const PREVIEW_SECS: u64 = 30;

/// Queue URI of a Deezer track: resolved to its preview when played.
pub const TRACK_URI_PREFIX: &str = "deezer:track:";
pub const DEFAULT_BASE: &str = "https://api.deezer.com";

/// The API origin, shared with the audio thread (tests point it at a mock).
pub type SharedBase = Arc<RwLock<String>>;

pub fn shared_base() -> SharedBase {
    Arc::new(RwLock::new(DEFAULT_BASE.to_string()))
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("deezer: {e}"))
}

fn base(s: &NodeState) -> String {
    s.deezer_base
        .read()
        .expect("deezer base")
        .trim_end_matches('/')
        .to_string()
}

pub fn track_uri(id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{id}")
}

fn page_url(kind: &str, id: &str) -> String {
    format!("https://www.deezer.com/{kind}/{id}")
}

fn numeric(id: &str) -> Result<&str, ApiError> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::bad_request("bad Deezer id"));
    }
    Ok(id)
}

/// Deezer answers 200 with `{"error": {...}}` for missing things.
fn check(v: Value, what: &str) -> Result<Value, ApiError> {
    if let Some(e) = v.get("error") {
        let code = e["code"].as_u64().unwrap_or(0);
        let msg = e["message"].as_str().unwrap_or("error");
        return if code == 800 || msg.contains("no data") {
            Err(ApiError::not_found(format!("no Deezer {what}")))
        } else {
            Err(upstream(format!("{what}: {msg}")))
        };
    }
    Ok(v)
}

async fn get_json(s: &NodeState, path: &str, query: &[(&str, String)]) -> Result<Value, ApiError> {
    let resp = s
        .http_client()
        .get(format!("{}{path}", base(s)))
        .query(query)
        .send()
        .await
        .map_err(upstream)?;
    if !resp.status().is_success() {
        return Err(upstream(format!("{path} answered {}", resp.status())));
    }
    crate::capped::json(resp, crate::capped::SERVICE_JSON_MAX)
        .await
        .map_err(upstream)
}

fn id_of(v: &Value) -> Option<String> {
    v["id"]
        .as_u64()
        .map(|i| i.to_string())
        .or_else(|| v["id"].as_str().map(str::to_string))
}

fn year_of(v: &Value) -> Option<i32> {
    v["release_date"]
        .as_str()
        .and_then(|d| d.get(..4))
        .and_then(|y| y.parse().ok())
}

fn cover(v: &Value) -> Option<String> {
    v["cover_big"]
        .as_str()
        .or(v["cover_medium"].as_str())
        .or(v["album"]["cover_big"].as_str())
        .or(v["album"]["cover_medium"].as_str())
        .or(v["picture_big"].as_str())
        .or(v["picture_medium"].as_str())
        .map(str::to_string)
}

/// An artist's top tracks on Deezer (30 s previews here), as hits.
pub(crate) async fn artist_top_tracks(
    s: &NodeState,
    artist_id: &str,
    limit: usize,
) -> Result<Vec<SourceHit>, ApiError> {
    let a = numeric(artist_id)?;
    let v = get_json(s, &format!("/artist/{a}/top"), &[("limit", limit.to_string())]).await?;
    Ok(v["data"]
        .as_array()
        .map(|l| l.iter().filter_map(|x| hit("track", x)).collect())
        .unwrap_or_default())
}

fn hit(kind: &str, v: &Value) -> Option<SourceHit> {
    let id = id_of(v)?;
    let (title, creator) = match kind {
        "artist" => (v["name"].as_str()?.to_string(), None),
        _ => (
            v["title"].as_str()?.to_string(),
            v["artist"]["name"].as_str().map(str::to_string),
        ),
    };
    Some(SourceHit {
        id: format!("{kind}:{id}"),
        title,
        creator,
        year: year_of(v),
        downloads: match kind {
            "artist" => v["nb_fan"].as_u64(),
            "track" => v["rank"].as_u64(),
            _ => None,
        },
        image: cover(v),
        kind: kind.into(),
        // What plays: a 30 s preview, not the song's full length (fresh-eyes review)
        duration_ms: v["duration"].as_u64().map(|d| d.min(PREVIEW_SECS) * 1000),
        library_artist_id: None,
        isrc: v["isrc"].as_str().map(str::to_string),
        upc: v["upc"].as_str().map(str::to_string),
        library_track_id: None,
        library_album_id: None,
        uri: (kind == "track").then(|| track_uri(&id)),
        album: (kind == "track")
            .then(|| v["album"]["title"].as_str().map(str::to_string))
            .flatten(),
        album_url: (kind == "track")
            .then(|| id_of(&v["album"]).map(|aid| page_url("album", &aid)))
            .flatten(),
        url: page_url(kind, &id),
    })
}

fn track(v: &Value, n: u32, artist: Option<&str>) -> Option<SourceTrack> {
    let id = id_of(v)?;
    Some(SourceTrack {
        title: v["title"].as_str()?.to_string(),
        track_no: v["track_position"].as_u64().map(|p| p as u32).or(Some(n)),
        disc_no: None,
        duration_ms: v["duration"].as_u64().map(|d| d.min(PREVIEW_SECS) * 1000),
        format: "MP3 preview (30 s)".into(),
        url: track_uri(&id),
        artist: v["artist"]["name"].as_str().or(artist).map(str::to_string),
        image: cover(&v["album"]).or_else(|| cover(v)),
        album: v["album"]["title"].as_str().map(str::to_string),
        album_url: id_of(&v["album"]).map(|aid| page_url("album", &aid)),
    })
}

fn album_item(v: &Value) -> Option<SourceItem> {
    let id = id_of(v)?;
    let artist = v["artist"]["name"].as_str().map(str::to_string);
    let tracks = v["tracks"]["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .enumerate()
                .filter_map(|(i, t)| track(t, i as u32 + 1, artist.as_deref()))
                .collect()
        })
        .unwrap_or_default();
    Some(SourceItem {
        source: SOURCE_ID.into(),
        id: format!("album:{id}"),
        title: v["title"].as_str()?.to_string(),
        creator: artist,
        year: year_of(v),
        description: v["label"].as_str().map(|l| format!("Label: {l}")),
        licence: None,
        image: cover(v),
        url: page_url("album", &id),
        tracks,
        library_album_id: None,
        ..Default::default()
    })
}

fn track_item(v: &Value) -> Option<SourceItem> {
    let id = id_of(v)?;
    let artist = v["artist"]["name"].as_str().map(str::to_string);
    Some(SourceItem {
        source: SOURCE_ID.into(),
        id: format!("track:{id}"),
        title: v["title"].as_str()?.to_string(),
        creator: artist.clone(),
        year: year_of(v).or_else(|| year_of(&v["album"])),
        description: v["album"]["title"].as_str().map(|a| format!("From {a}")),
        licence: None,
        image: cover(v),
        url: page_url("track", &id),
        tracks: track(v, 1, artist.as_deref()).into_iter().collect(),
        library_album_id: None,
        ..Default::default()
    })
}

pub struct Deezer;

#[async_trait::async_trait]
impl StreamingService for Deezer {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn unified(&self, _s: &NodeState) -> bool {
        true
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play", "artists"]
    }

    fn info(&self, _s: &NodeState) -> SourceInfo {
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Deezer".into(),
            description: "Catalogue, artists and 30-second previews without an account; full streams need a Deezer partner agreement".into(),
            status: "previews".into(),
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let q = |kind: &'static str, n: u32| async move {
            let v = get_json(
                s,
                &format!("/search/{kind}"),
                &[("q", term.to_string()), ("limit", n.to_string())],
            )
            .await?;
            Ok::<Vec<SourceHit>, ApiError>(
                v["data"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|x| hit(kind, x)).collect())
                    .unwrap_or_default(),
            )
        };
        let (artists, albums, tracks) =
            tokio::join!(q("artist", 5), q("album", limit.min(20)), q("track", limit));
        // Deezer ranks tribute acts and "DJ <name>" high; the exact name goes first,
        // and only a few artists are worth a chip.
        let needle = term.trim().to_lowercase();
        let mut artists = artists?;
        artists.sort_by_key(|h| {
            let name = h.title.to_lowercase();
            if name == needle {
                0
            } else if name.starts_with(&needle) || needle.starts_with(&name) {
                1
            } else if name.contains(&needle) {
                2
            } else {
                3
            }
        });
        artists.truncate(3);
        let mut out = Vec::new();
        out.extend(artists);
        out.extend(albums?);
        out.extend(tracks?);
        Ok(out)
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        if let Some(a) = id.strip_prefix("album:") {
            let v = check(
                get_json(s, &format!("/album/{}", numeric(a)?), &[]).await?,
                "album",
            )?;
            return album_item(&v).ok_or_else(|| upstream("album without title"));
        }
        let t = id.strip_prefix("track:").unwrap_or(id);
        let v = check(
            get_json(s, &format!("/track/{}", numeric(t)?), &[]).await?,
            "track",
        )?;
        track_item(&v).ok_or_else(|| upstream("track without title"))
    }

    async fn artist(&self, s: &NodeState, id: &str) -> Result<SourceArtist, ApiError> {
        let a = numeric(id.strip_prefix("artist:").unwrap_or(id))?;
        let ar = check(get_json(s, &format!("/artist/{a}"), &[]).await?, "artist")?;
        let name = ar["name"].as_str().unwrap_or("").to_string();
        let (albums, catalogue) = artist_catalogue(s, a, &name).await;
        Ok(SourceArtist {
            source: SOURCE_ID.into(),
            id: format!("artist:{a}"),
            name,
            image: cover(&ar),
            url: page_url("artist", a),
            albums,
            library_artist_id: None,
            catalogue: Some(catalogue),
        })
    }
}

/// An artist's whole catalogue on Deezer (up to [`crate::releases::MAX_RELEASES`]): `index`
/// pages of 100 until Deezer's `total`, each album with its `record_type`. Calls are bounded by
/// pages, not by usable rows. Complete only when every row of Deezer's `total` arrived and every
/// row was usable; a page that fails, an empty page while there is more, rows without an id or
/// title, or a list ending short of its `total` are said.
async fn artist_catalogue(s: &NodeState, a: &str, name: &str) -> (Vec<ArtistRelease>, Catalogue) {
    let max = crate::releases::MAX_RELEASES;
    let mut cat = Catalogue {
        source: SOURCE_ID.into(),
        ..Default::default()
    };
    let mut out: Vec<ArtistRelease> = Vec::new();
    let mut index = 0usize;
    let mut unusable = 0usize;
    let mut reached_end = false;
    for page_no in 0..crate::releases::max_pages(100) {
        let page = match get_json(
            s,
            &format!("/artist/{a}/albums"),
            &[("limit", "100".to_string()), ("index", index.to_string())],
        )
        .await
        .and_then(|v| check(v, "albums"))
        {
            Ok(p) => p,
            Err(e) => {
                cat.error = Some(e.message);
                break;
            }
        };
        if let Some(t) = page["total"].as_u64() {
            cat.total = Some(t);
        }
        let items = page["data"].as_array().cloned().unwrap_or_default();
        index += items.len();
        for x in &items {
            if out.len() == max {
                cat.truncated = true;
                break;
            }
            match hit("album", x) {
                Some(mut h) => {
                    h.creator = Some(name.to_string());
                    out.push(ArtistRelease {
                        hit: h,
                        release: crate::releases::deezer(x),
                    });
                }
                None => unusable += 1,
            }
        }
        if cat.truncated {
            break;
        }
        let more_by_total = cat.total.is_some_and(|t| (index as u64) < t);
        if !page["next"].is_string() || cat.total.is_some_and(|t| (index as u64) >= t) {
            reached_end = true;
            if more_by_total {
                cat.error = Some(format!(
                    "Deezer listed {index} of its {} releases",
                    cat.total.unwrap_or(0)
                ));
            }
            break;
        }
        if items.is_empty() {
            cat.error = Some(format!(
                "Deezer's page {} brought nothing new but said there was more",
                page_no + 1
            ));
            break;
        }
        if out.len() == max {
            cat.truncated = true;
            break;
        }
    }
    if !reached_end && cat.error.is_none() {
        cat.truncated = true;
    }
    if unusable > 0 && cat.error.is_none() {
        cat.error = Some(format!(
            "Deezer sent {} without an id or title",
            crate::plural(unusable as u64, "release")
        ));
    }
    crate::releases::dedupe(&mut out);
    crate::releases::sort_releases(&mut out);
    cat.complete = cat.error.is_none() && !cat.truncated && reached_end;
    (out, cat)
}

// ---- versions: the same release on Deezer, by UPC / ISRC ----

fn version(kind: &str, v: &Value) -> Option<Version> {
    let id = id_of(v)?;
    let mut label = format!("Deezer · {}", v["title"].as_str()?);
    if v["explicit_lyrics"].as_bool() == Some(true) {
        label.push_str(" (explicit)");
    }
    Some(Version {
        page: None,
        source: SOURCE_ID.into(),
        id: format!("{kind}:{id}"),
        label,
        url: page_url(kind, &id),
        uri: (kind == "track").then(|| track_uri(&id)),
        ..Default::default()
    })
}

pub(crate) async fn album_versions(s: &NodeState, album: &pm_model::Album) -> Result<Vec<Version>, ApiError> {
    let Some(upc) = album.upc.as_ref() else {
        return Ok(Vec::new());
    };
    let key = format!("deezer.version.album.{}", album.id.unwrap_or(0));
    if let Some(v) = crate::tidal::cache_get(s, &key) {
        return Ok(v);
    }
    let out = match get_json(s, &format!("/album/upc:{upc}"), &[])
        .await
        .and_then(|v| check(v, "album"))
    {
        Ok(v) => version("album", &v).into_iter().collect(),
        Err(e) if e.status == StatusCode::NOT_FOUND => Vec::new(),
        Err(e) => return Err(e),
    };
    crate::tidal::cache_put(s, &key, &out);
    Ok(out)
}

pub(crate) async fn track_versions(s: &NodeState, track: &pm_model::Track) -> Result<Vec<Version>, ApiError> {
    let Some(isrc) = track.isrc.as_ref() else {
        return Ok(Vec::new());
    };
    isrc_versions(s, &isrc.to_string()).await
}

/// Deezer's track with this ISRC (public catalogue, no account; cached per ISRC).
/// Whether Deezer plays a track's preview here: `Err` says why not (not offered in this country,
/// no preview).
pub(crate) async fn track_playable(s: &NodeState, id: &str) -> Result<(), String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("not a Deezer track".into());
    }
    let v = get_json(s, &format!("/track/{id}"), &[])
        .await
        .map_err(|e| format!("Deezer didn't answer ({})", e.message))?;
    if v["readable"].as_bool() == Some(false) {
        return Err("Deezer doesn't offer it in this country".into());
    }
    if v["preview"].as_str().is_none_or(str::is_empty) {
        return Err("Deezer has no preview of it".into());
    }
    Ok(())
}

/// The album of a Deezer track: (title, link, cover, year).
pub(crate) async fn track_album(
    s: &NodeState,
    id: &str,
) -> Option<(String, String, Option<String>, Option<i32>)> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let v = get_json(s, &format!("/track/{id}"), &[]).await.ok()?;
    let a = &v["album"];
    let aid = id_of(a)?;
    Some((
        a["title"].as_str()?.to_string(),
        page_url("album", &aid),
        cover(a),
        year_of(a).or_else(|| year_of(&v)),
    ))
}

/// A Deezer track's ISRC.
pub(crate) async fn track_isrc(s: &NodeState, id: &str) -> Option<String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let v = get_json(s, &format!("/track/{id}"), &[]).await.ok()?;
    v["isrc"].as_str().map(str::to_string)
}

pub(crate) async fn isrc_versions(s: &NodeState, isrc: &str) -> Result<Vec<Version>, ApiError> {
    let key = format!("deezer.version.isrc.{isrc}");
    if let Some(v) = crate::tidal::cache_get(s, &key) {
        return Ok(v);
    }
    let out = match get_json(s, &format!("/track/isrc:{isrc}"), &[])
        .await
        .and_then(|v| check(v, "track"))
    {
        Ok(v) => version("track", &v).into_iter().collect(),
        Err(e) if e.status == StatusCode::NOT_FOUND => Vec::new(),
        Err(e) => return Err(e),
    };
    crate::tidal::cache_put(s, &key, &out);
    Ok(out)
}

// ---- playback ----

/// The preview URL of a track (blocking; used on the audio thread).
pub(crate) fn preview_url_blocking(base: &SharedBase, id: &str) -> Result<String, String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("bad Deezer track id".into());
    }
    let b = base
        .read()
        .map_err(|_| "deezer base")?
        .trim_end_matches('/')
        .to_string();
    let resp = crate::sources::http_client()
        .get(format!("{b}/track/{id}"))
        .send()
        .map_err(|e| e.to_string())?;
    let v: Value =
        crate::capped::json_blocking(resp, crate::capped::SMALL_JSON_MAX).map_err(|e| e.to_string())?;
    if let Some(e) = v.get("error") {
        return Err(format!(
            "Deezer: {}",
            e["message"].as_str().unwrap_or("no such track")
        ));
    }
    v["preview"]
        .as_str()
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "Deezer has no preview for this track".into())
}

pub(crate) fn open_track_blocking(
    base: &SharedBase,
    id: &str,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let url = preview_url_blocking(base, id).map_err(|reason| pm_zones::SourceError::Open {
        uri: track_uri(id),
        reason,
    })?;
    crate::sources::open_http_stream(&url)
}

/// `GET /v1/sources/deezer/stream/{id}`: sends browsers to the preview.
pub(crate) async fn stream(
    axum::extract::State(s): axum::extract::State<Arc<NodeState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<axum::response::Redirect, ApiError> {
    numeric(&id)?;
    let v = check(get_json(&s, &format!("/track/{id}"), &[]).await?, "track")?;
    let url = v["preview"]
        .as_str()
        .filter(|p| !p.is_empty())
        .ok_or_else(|| ApiError::not_found("Deezer has no preview for this track"))?;
    Ok(axum::response::Redirect::temporary(url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hits_carry_identity_and_queue_uris() {
        let t: Value = serde_json::json!({"id": 138547415, "title": "Creep", "isrc": "GBAYE9200070", "duration": 238,
            "artist": {"name": "Radiohead"}, "album": {"cover_medium": "http://img/x.jpg", "release_date": "1993-02-22"}});
        let h = hit("track", &t).unwrap();
        assert_eq!(h.id, "track:138547415");
        assert_eq!(h.uri.as_deref(), Some("deezer:track:138547415"));
        assert_eq!(h.isrc.as_deref(), Some("GBAYE9200070"));
        assert_eq!(h.duration_ms, Some(30_000), "what plays: the preview");
        assert_eq!(h.image.as_deref(), Some("http://img/x.jpg"));
        let a: Value = serde_json::json!({"id": 1, "name": "Radiohead", "nb_fan": 7, "picture_big": "p"});
        let h = hit("artist", &a).unwrap();
        assert_eq!(
            (h.id.as_str(), h.title.as_str(), h.downloads),
            ("artist:1", "Radiohead", Some(7))
        );
        assert!(h.uri.is_none());
        assert!(check(
            serde_json::json!({"error": {"code": 800, "message": "no data"}}),
            "album"
        )
        .is_err());
    }

    async fn check_get_json_oversized(stated: bool) {
        let base = crate::capped::test_http::serve(move |_| crate::capped::test_http::MockReply::Oversized {
            status: "200 OK",
            content_type: "application/json",
            stated_len: stated,
            prefix: br#"{"id":1"#,
            suffix: b"}",
            total_len: crate::capped::SERVICE_JSON_MAX + 1,
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        *s.deezer_base.write().unwrap() = base;
        let e = get_json(&s, "/track/1", &[]).await.unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SERVICE_JSON_MAX >> 10
        )));
    }

    fn check_preview_url_oversized(stated: bool) {
        let base = crate::capped::test_http::serve(move |_| crate::capped::test_http::MockReply::Oversized {
            status: "200 OK",
            content_type: "application/json",
            stated_len: stated,
            prefix: br#"{"preview":"http://cdn/p.mp3""#,
            suffix: b"}",
            total_len: crate::capped::SMALL_JSON_MAX + 1,
        });
        let shared = Arc::new(RwLock::new(base));
        let e = preview_url_blocking(&shared, "1").unwrap_err();
        assert!(e.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn get_json_stated_oversized_is_refused() {
        check_get_json_oversized(true).await;
    }

    #[tokio::test]
    async fn get_json_unstated_oversized_is_refused() {
        check_get_json_oversized(false).await;
    }

    #[test]
    fn preview_url_blocking_stated_oversized_is_refused() {
        check_preview_url_oversized(true);
    }

    #[test]
    fn preview_url_blocking_unstated_oversized_is_refused() {
        check_preview_url_oversized(false);
    }

    #[tokio::test]
    async fn normal_and_status_errors_stay_the_same() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let mode = Arc::new(AtomicUsize::new(0));
        let m = mode.clone();
        let base = crate::capped::test_http::serve(move |_| match m.load(Ordering::SeqCst) {
            0 => crate::capped::test_http::MockReply::Small("401 Unauthorized", "text/plain", Vec::new()),
            1 => crate::capped::test_http::MockReply::Small("404 Not Found", "text/plain", Vec::new()),
            2 => {
                crate::capped::test_http::MockReply::Small("429 Too Many Requests", "text/plain", Vec::new())
            }
            3 => crate::capped::test_http::MockReply::Small(
                "503 Service Unavailable",
                "text/plain",
                Vec::new(),
            ),
            _ => crate::capped::test_http::MockReply::Small(
                "200 OK",
                "application/json",
                br#"{"id":1}"#.to_vec(),
            ),
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        *s.deezer_base.write().unwrap() = base;
        for (step, code) in [(0, "401"), (1, "404"), (2, "429"), (3, "503")] {
            mode.store(step, Ordering::SeqCst);
            let e = get_json(&s, "/track/1", &[]).await.unwrap_err();
            assert!(e.message.contains(code), "{code}: {}", e.message);
        }
        mode.store(4, Ordering::SeqCst);
        assert_eq!(get_json(&s, "/track/1", &[]).await.unwrap()["id"], 1);
    }
}
