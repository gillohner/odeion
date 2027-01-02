//! Your Jellyfin (or Emby) server as a source: thin node wrapper over [`pm_sources::jellyfin`].

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use std::sync::{Arc, RwLock};

pub use pm_sources::jellyfin::{
    auth_header, canonical_song, hit, track_uri, Server, SETTING, SOURCE_ID, TRACK_URI_PREFIX,
};

pub type Shared = Arc<RwLock<Option<Server>>>;

pub fn load(lib: &pm_library::Library) -> Option<Server> {
    lib.get_setting(SETTING)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str::<Server>(&j).ok())
        .filter(|srv| pm_sources::jellyfin::validate_server(srv).is_ok())
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("Jellyfin: {e}"))
}

fn server(s: &NodeState) -> Result<Server, ApiError> {
    s.jellyfin.read().expect("jellyfin").clone().ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "sign in to your Jellyfin first (Settings › Music services)",
        )
    })
}

pub(crate) fn connected(s: &NodeState) -> bool {
    s.jellyfin.read().expect("jellyfin").is_some()
}

pub struct Jellyfin;

#[async_trait::async_trait]
impl StreamingService for Jellyfin {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play", "playlists"]
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        let srv = s.jellyfin.read().expect("jellyfin").clone();
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Jellyfin".into(),
            description: match &srv {
                Some(v) => format!(
                    "Your Jellyfin{} at {}",
                    v.server_name
                        .as_ref()
                        .map(|n| format!(" “{n}”"))
                        .unwrap_or_default(),
                    v.url
                ),
                None => "Your Jellyfin or Emby server's music".into(),
            },
            status: if srv.is_some() { "ready" } else { "needs_config" }.into(),
        }
    }

    fn unified(&self, s: &NodeState) -> bool {
        connected(s)
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let srv = server(s)?;
        Ok(pm_sources::jellyfin::search(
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
            pm_sources::jellyfin::item(&pm_sources::media_server::async_client_for(&srv.url), &srv, id)
                .await?,
        )
    }
}

// ---- playback ----

/// Open `jellyfin:track:<id>` for a zone: the original file, the token in the `Authorization` header.
pub(crate) fn open_track_blocking(
    shared: &Shared,
    id: &str,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let fail = |reason: String| pm_zones::SourceError::Open {
        uri: track_uri(id),
        reason,
    };
    pm_sources::jellyfin::valid_id(id).map_err(|e| fail(e.message))?;
    let srv = shared
        .read()
        .map_err(|_| fail("server settings".into()))?
        .clone()
        .ok_or_else(|| fail("no Jellyfin is connected".into()))?;
    let url = pm_sources::jellyfin::stream_url(&srv, id);
    let headers = [(
        "Authorization".to_string(),
        auth_header(&srv.device_id, Some(&srv.token)),
    )];
    crate::sources::open_media_server_stream_for(&url, &headers, false).map_err(|e| match e {
        pm_zones::SourceError::Open { reason, .. } => fail(reason.replace(&srv.token, "<token>")),
        other => other,
    })
}

async fn relay(
    s: &NodeState,
    url: String,
    fallback_type: &str,
) -> Result<axum::response::Response, ApiError> {
    let srv = server(s)?;
    let resp = pm_sources::media_server::async_client_for(&srv.url)
        .get(url)
        .header(
            reqwest::header::AUTHORIZATION,
            auth_header(&srv.device_id, Some(&srv.token)),
        )
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(if resp.status() == StatusCode::NOT_FOUND {
            ApiError::not_found("Jellyfin has no such item")
        } else {
            upstream(format!("answered {}", resp.status()))
        });
    }
    if fallback_type.starts_with("image/") {
        return crate::art::relayed_picture(resp, "private, max-age=3600").await;
    }
    let raw_ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    let ctype = pm_sources::guarded::safe_audio_mime(raw_ct, "audio/flac")
        .map_err(|m| upstream(format!("stream: {m}")))?;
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

/// `GET /v1/sources/jellyfin/stream/{id}`: the original file for browsers.
pub(crate) async fn stream(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let id = pm_sources::jellyfin::valid_id(&id)?.to_string();
    let srv = server(&s)?;
    relay(&s, pm_sources::jellyfin::stream_url(&srv, &id), "audio/flac").await
}

/// `GET /v1/sources/jellyfin/cover/{id}`.
pub(crate) async fn cover(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let id = pm_sources::jellyfin::valid_id(&id)?.to_string();
    let srv = server(&s)?;
    relay(
        &s,
        pm_sources::jellyfin::upstream_cover_url(&srv, &id),
        "image/jpeg",
    )
    .await
}

// ---- signing in ----

/// `GET /v1/sources/jellyfin/server`: never the token.
pub(crate) async fn get_server(State(s): State<Arc<NodeState>>) -> ApiResult<JellyfinView> {
    Ok(Json(pm_sources::jellyfin::view(
        s.jellyfin.read().expect("jellyfin").as_ref(),
    )))
}

/// `PUT /v1/sources/jellyfin/server {url, user, password}`: signs in once; the password is used
/// for that request only, then dropped. The access token is what the node keeps.
pub(crate) async fn sign_in(
    State(s): State<Arc<NodeState>>,
    Json(body): Json<JellyfinSignIn>,
) -> ApiResult<JellyfinView> {
    let existing = s
        .jellyfin
        .read()
        .expect("jellyfin")
        .as_ref()
        .map(|v| v.device_id.clone());
    let srv = pm_sources::jellyfin::sign_in(
        &pm_sources::media_server::async_client(),
        body,
        existing.as_deref(),
    )
    .await?;
    s.library
        .lock()
        .expect("library poisoned")
        .set_setting(SETTING, &serde_json::to_string(&srv).expect("serializes"))?;
    *s.jellyfin.write().expect("jellyfin") = Some(srv.clone());
    tracing::info!(url = %srv.url, user = %srv.user_name, "Jellyfin signed in");
    Ok(Json(pm_sources::jellyfin::view(Some(&srv))))
}

/// `DELETE /v1/sources/jellyfin/server`: signs out (Jellyfin drops the token) and forgets it.
pub(crate) async fn sign_out(State(s): State<Arc<NodeState>>) -> ApiResult<JellyfinView> {
    let current = s.jellyfin.read().expect("jellyfin").clone();
    if let Some(srv) = current {
        pm_sources::jellyfin::sign_out_upstream(&pm_sources::media_server::async_client_for(&srv.url), &srv)
            .await;
    }
    s.library
        .lock()
        .expect("library poisoned")
        .delete_setting(SETTING)?;
    *s.jellyfin.write().expect("jellyfin") = None;
    Ok(Json(pm_sources::jellyfin::view(None)))
}

/// `GET /v1/sources/jellyfin/playlists`.
pub(crate) async fn playlists(State(s): State<Arc<NodeState>>) -> ApiResult<Vec<SubsonicPlaylist>> {
    let srv = server(&s)?;
    Ok(Json(
        pm_sources::jellyfin::playlists(&pm_sources::media_server::async_client_for(&srv.url), &srv).await?,
    ))
}

/// `POST /v1/sources/jellyfin/playlists/{id}/import`: a private Pubky playlist of the songs
/// Jellyfin knows by MusicBrainz recording.
pub(crate) async fn import_playlist(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> ApiResult<crate::tidal::ImportReport> {
    let srv = server(&s)?;
    let pl = pm_sources::jellyfin::playlist_for_import(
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
