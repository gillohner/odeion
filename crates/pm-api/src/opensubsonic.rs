//! Your own (Open)Subsonic server as a source: thin node wrapper over [`pm_sources::opensubsonic`].

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use std::sync::{Arc, RwLock};

pub use pm_sources::opensubsonic::{
    canonical_song, song_hit, track_uri, Server, SETTING, SOURCE_ID, TRACK_URI_PREFIX,
};

pub type Shared = Arc<RwLock<Option<Server>>>;

/// The server saved in the library, for the node's start.
pub fn load(lib: &pm_library::Library) -> Option<Server> {
    lib.get_setting(SETTING)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str::<Server>(&j).ok())
        .filter(|srv| pm_sources::opensubsonic::validate_server(srv).is_ok())
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("your Subsonic server: {e}"))
}

fn server(s: &NodeState) -> Result<Server, ApiError> {
    s.opensubsonic
        .read()
        .expect("opensubsonic")
        .clone()
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::PRECONDITION_FAILED,
                "connect your Subsonic server first (Settings › Music services)",
            )
        })
}

pub(crate) fn connected(s: &NodeState) -> bool {
    s.opensubsonic.read().expect("opensubsonic").is_some()
}

pub struct OpenSubsonic;

#[async_trait::async_trait]
impl StreamingService for OpenSubsonic {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play", "playlists"]
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        let srv = s.opensubsonic.read().expect("opensubsonic").clone();
        SourceInfo {
            id: SOURCE_ID.into(),
            name: srv
                .as_ref()
                .map(pm_sources::opensubsonic::server_name)
                .unwrap_or_else(|| "Your server".into()),
            description: match &srv {
                Some(v) => format!("Your Subsonic server at {}", v.url),
                None => "Navidrome, Airsonic, Gonic, Ampache or any OpenSubsonic server you run".into(),
            },
            status: if srv.is_some() { "ready" } else { "needs_config" }.into(),
        }
    }

    fn unified(&self, s: &NodeState) -> bool {
        connected(s)
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let srv = server(s)?;
        Ok(pm_sources::opensubsonic::search(
            &pm_sources::media_server::async_client_for(&srv.url),
            &srv,
            term,
            limit,
        )
        .await?)
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        let srv = server(s)?;
        Ok(
            pm_sources::opensubsonic::item(&pm_sources::media_server::async_client_for(&srv.url), &srv, id)
                .await?,
        )
    }
}

// ---- playback ----

/// Open `subsonic:track:<id>` for a zone: a freshly signed stream URL (original file, no transcoding).
pub(crate) fn open_track_blocking(
    shared: &Shared,
    id: &str,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let fail = |reason: String| pm_zones::SourceError::Open {
        uri: track_uri(id),
        reason,
    };
    pm_sources::opensubsonic::valid_id(id).map_err(|e| fail(e.message))?;
    let srv = shared
        .read()
        .map_err(|_| fail("server settings".into()))?
        .clone()
        .ok_or_else(|| fail("no Subsonic server is connected".into()))?;
    let url = pm_sources::opensubsonic::signed_url(&srv, "stream", &[("id", id), ("format", "raw")])
        .map_err(fail)?;
    let signed = url.query().map(str::to_string).unwrap_or_default();
    crate::sources::open_media_server_stream(url.as_str()).map_err(|e| match e {
        pm_zones::SourceError::Open { reason, .. } => fail(reason.replace(&signed, "<signed>")),
        other => other,
    })
}

async fn relay(
    s: &NodeState,
    method: &str,
    params: &[(&str, &str)],
    fallback_type: &str,
) -> Result<axum::response::Response, ApiError> {
    let srv = server(s)?;
    let url = pm_sources::opensubsonic::signed_url(&srv, method, params).map_err(upstream)?;
    let resp = pm_sources::media_server::async_client_for(&srv.url)
        .get(url)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("{method} answered {}", resp.status())));
    }
    let said = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    // Subsonic answers an error as a document with 200
    if said == "application/json" || said == "text/xml" || said == "application/xml" || said.ends_with("+xml")
    {
        return Err(ApiError::not_found(format!(
            "the server has no {method} for this id"
        )));
    }
    if fallback_type.starts_with("image/") {
        return crate::art::relayed_picture(resp, "private, max-age=3600").await;
    }
    let fallback_static: &'static str = match fallback_type {
        "audio/mpeg" => "audio/mpeg",
        _ => "audio/flac",
    };
    let ctype = pm_sources::guarded::safe_audio_mime(Some(&said), fallback_static)
        .map_err(|m| upstream(format!("{method}: {m}")))?;
    let mut out = axum::response::Response::builder()
        .header(axum::http::header::CONTENT_TYPE, ctype)
        .header(axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            axum::http::header::CONTENT_SECURITY_POLICY,
            crate::art::PASSIVE_CSP,
        )
        .header(axum::http::header::CACHE_CONTROL, "private, max-age=3600");
    if let Some(n) = resp.content_length() {
        out = out.header(axum::http::header::CONTENT_LENGTH, n);
    }
    out.body(axum::body::Body::from_stream(resp.bytes_stream()))
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// `GET /v1/sources/subsonic/stream/{id}`: a song for browsers (MP3 320 when the server
/// transcodes, else the original).
pub(crate) async fn stream(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let id = pm_sources::opensubsonic::valid_id(&id)?.to_string();
    let mp3 = [("id", id.as_str()), ("format", "mp3"), ("maxBitRate", "320")];
    match relay(&s, "stream", &mp3, "audio/mpeg").await {
        Err(e) if e.status == StatusCode::NOT_FOUND => {
            relay(
                &s,
                "stream",
                &[("id", id.as_str()), ("format", "raw")],
                "audio/flac",
            )
            .await
        }
        other => other,
    }
}

/// `GET /v1/sources/subsonic/cover/{id}`.
pub(crate) async fn cover(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let id = pm_sources::opensubsonic::valid_id(&id)?.to_string();
    relay(&s, "getCoverArt", &[("id", &id), ("size", "600")], "image/jpeg").await
}

// ---- connecting the server ----

/// `GET /v1/sources/subsonic/server`: the connected server, never the password.
pub(crate) async fn get_server(State(s): State<Arc<NodeState>>) -> ApiResult<SubsonicServerView> {
    Ok(Json(pm_sources::opensubsonic::view(
        s.opensubsonic.read().expect("opensubsonic").as_ref(),
    )))
}

/// `PUT /v1/sources/subsonic/server {url, user, password}`: checked with `ping` before it is kept.
pub(crate) async fn set_server(
    State(s): State<Arc<NodeState>>,
    Json(body): Json<SubsonicServerForm>,
) -> ApiResult<SubsonicServerView> {
    let srv = pm_sources::opensubsonic::connect(&pm_sources::media_server::async_client(), body).await?;
    s.library
        .lock()
        .expect("library poisoned")
        .set_setting(SETTING, &serde_json::to_string(&srv).expect("serializes"))?;
    *s.opensubsonic.write().expect("opensubsonic") = Some(srv.clone());
    tracing::info!(url = %srv.url, kind = ?srv.kind, "Subsonic server connected");
    Ok(Json(pm_sources::opensubsonic::view(Some(&srv))))
}

/// `DELETE /v1/sources/subsonic/server`.
pub(crate) async fn forget_server(State(s): State<Arc<NodeState>>) -> ApiResult<SubsonicServerView> {
    s.library
        .lock()
        .expect("library poisoned")
        .delete_setting(SETTING)?;
    *s.opensubsonic.write().expect("opensubsonic") = None;
    Ok(Json(pm_sources::opensubsonic::view(None)))
}

/// `GET /v1/sources/subsonic/playlists`: the server's playlists.
pub(crate) async fn playlists(State(s): State<Arc<NodeState>>) -> ApiResult<Vec<SubsonicPlaylist>> {
    let srv = server(&s)?;
    Ok(Json(
        pm_sources::opensubsonic::playlists(&pm_sources::media_server::async_client_for(&srv.url), &srv)
            .await?,
    ))
}

/// `POST /v1/sources/subsonic/playlists/{id}/import`: a private Pubky playlist of the songs the
/// server can name (MusicBrainz id or ISRC); the rest are counted as skipped.
pub(crate) async fn import_playlist(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> ApiResult<crate::tidal::ImportReport> {
    let srv = server(&s)?;
    let pl = pm_sources::opensubsonic::playlist_for_import(
        &pm_sources::media_server::async_client_for(&srv.url),
        &srv,
        &id,
    )
    .await?;
    let imported = pl.uris.len();
    let Json(detail) = crate::playlists::create(
        State(s.clone()),
        Json(CreatePlaylist {
            name: pl.name,
            description: pl.description,
            image: None,
            uris: pl.uris,
            track_ids: Vec::new(),
            sources: Vec::new(),
            ..Default::default()
        }),
    )
    .await?;
    Ok(Json(crate::tidal::ImportReport {
        imported,
        skipped: pl.skipped,
        omitted: pl.omitted,
        truncated: pl.omitted > 0,
        playlist: Some(detail),
        ..Default::default()
    }))
}
