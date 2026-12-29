//! Your Plex Media Server as a source: thin node wrapper over [`pm_sources::plex`].

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use serde_json::Value;
use std::sync::{Arc, RwLock};

pub use pm_sources::plex::{
    hit, track_uri, PlexConnect, PlexPin, PlexPinStatus, PlexView, Server, CLIENT_ID_SETTING, PLEX_TV,
    PRODUCT, SETTING, SOURCE_ID, TRACK_URI_PREFIX,
};

/// What the node knows about Plex: the server, its own client id, and plex.tv's origin
/// (tests point it at a mock).
#[derive(Clone, Debug, Default)]
pub struct Plex {
    pub server: Option<Server>,
    pub client_id: String,
    pub tv_base: String,
}

pub type Shared = Arc<RwLock<Plex>>;

/// Loads the server and this node's Plex client id (made once, then kept).
pub fn load(lib: &pm_library::Library) -> Plex {
    let client_id = match lib.get_setting(CLIENT_ID_SETTING).ok().flatten() {
        Some(id) => id,
        None => {
            let id = format!("pubky-music-{}", crate::tidal::random_urlsafe(12));
            let _ = lib.set_setting(CLIENT_ID_SETTING, &id);
            id
        }
    };
    Plex {
        server: lib
            .get_setting(SETTING)
            .ok()
            .flatten()
            .and_then(|j| serde_json::from_str::<Server>(&j).ok())
            .filter(|srv| {
                pm_sources::plex::validate_server(srv, &pm_sources::guarded::TestAllow::default()).is_ok()
            }),
        client_id,
        tv_base: PLEX_TV.into(),
    }
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("Plex: {e}"))
}

fn server(s: &NodeState) -> Result<Server, ApiError> {
    s.plex.read().expect("plex").server.clone().ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "connect your Plex first (Settings › Music services)",
        )
    })
}

pub(crate) fn connected(s: &NodeState) -> bool {
    s.plex.read().expect("plex").server.is_some()
}

fn client_id(s: &NodeState) -> String {
    s.plex.read().expect("plex").client_id.clone()
}

pub struct PlexSource;

#[async_trait::async_trait]
impl StreamingService for PlexSource {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play"]
    }

    fn stage(&self) -> &'static str {
        "beta"
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        let srv = s.plex.read().expect("plex").server.clone();
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Plex".into(),
            description: match &srv {
                Some(v) => format!(
                    "Your Plex{} at {}",
                    v.server_name
                        .as_ref()
                        .map(|n| format!(" “{n}”"))
                        .unwrap_or_default(),
                    v.url
                ),
                None => "Your Plex Media Server's music".into(),
            },
            status: if srv.is_some() { "ready" } else { "needs_config" }.into(),
        }
    }

    fn unified(&self, s: &NodeState) -> bool {
        connected(s)
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let srv = server(s)?;
        let http = pm_sources::plex::async_client_for(&srv, &pm_sources::guarded::TestAllow::default())?;
        Ok(pm_sources::plex::search(&http, &client_id(s), &srv, term, limit).await?)
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        let srv = server(s)?;
        let http = pm_sources::plex::async_client_for(&srv, &pm_sources::guarded::TestAllow::default())?;
        Ok(pm_sources::plex::item(&http, &client_id(s), &srv, id).await?)
    }
}

// ---- playback ----

/// Open `plex:track:<ratingKey>` for a zone: the original file, the token kept in headers.
pub(crate) fn open_track_blocking(
    shared: &Shared,
    id: &str,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let fail = |reason: String| pm_zones::SourceError::Open {
        uri: track_uri(id),
        reason,
    };
    pm_sources::plex::valid_id(id).map_err(|e| fail(e.message))?;
    let (srv, cid) = {
        let p = shared.read().map_err(|_| fail("server settings".into()))?;
        (
            p.server
                .clone()
                .ok_or_else(|| fail("no Plex is connected".into()))?,
            p.client_id.clone(),
        )
    };
    let allow = pm_sources::guarded::TestAllow::default();
    let http = pm_sources::plex::blocking_client_for(&srv, &allow, std::time::Duration::from_secs(20))
        .map_err(|e| fail(e.message))?;
    let base = srv.url.trim_end_matches('/');
    let redact = |e: String| e.replace(&srv.token, "<token>");
    let resp = pm_sources::plex::blocking_with_headers(
        http.get(format!("{base}/library/metadata/{id}")),
        &cid,
        Some(&srv.token),
    )
    .send()
    .and_then(|r| r.error_for_status())
    .map_err(|e| fail(redact(e.without_url().to_string())))?;
    let meta: Value = crate::capped::json_blocking(resp, crate::capped::MEDIA_SERVER_MAX)
        .map_err(|e| fail(redact(e.to_string())))?;
    let key = pm_sources::plex::metadata(&meta)
        .first()
        .and_then(pm_sources::plex::part_key)
        .ok_or_else(|| fail("Plex has no file for this track".into()))?;
    let base_parsed = reqwest::Url::parse(base).map_err(|_| fail("bad Plex server URL".into()))?;
    let expected_prefix = format!("{}/library/parts/", base_parsed.path().trim_end_matches('/'));
    let joined = reqwest::Url::parse(&format!("{base}{key}"))
        .map_err(|_| fail("Plex returned an invalid file path".into()))?;
    if !joined.path().starts_with(&expected_prefix) {
        return Err(fail("Plex returned an invalid file path".into()));
    }
    let headers = [
        ("Accept".to_string(), "*/*".to_string()),
        ("X-Plex-Product".to_string(), PRODUCT.to_string()),
        (
            "X-Plex-Version".to_string(),
            env!("CARGO_PKG_VERSION").to_string(),
        ),
        ("X-Plex-Client-Identifier".to_string(), cid),
        ("X-Plex-Token".to_string(), srv.token.clone()),
    ];
    crate::sources::open_media_server_stream_for(joined.as_str(), &headers, !srv.owned).map_err(|e| match e {
        pm_zones::SourceError::Open { reason, .. } => fail(redact(reason)),
        other => other,
    })
}

async fn relay(
    s: &NodeState,
    url: String,
    fallback_type: &str,
) -> Result<axum::response::Response, ApiError> {
    let srv = server(s)?;
    let http = pm_sources::plex::async_client_for(&srv, &pm_sources::guarded::TestAllow::default())?;
    let resp = pm_sources::plex::with_headers(http.get(url), &client_id(s), Some(&srv.token))
        .header(reqwest::header::ACCEPT, "*/*")
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(if resp.status() == StatusCode::NOT_FOUND {
            ApiError::not_found("Plex has no such item")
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

/// `GET /v1/sources/plex/stream/{id}`: the original file for browsers.
pub(crate) async fn stream(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let srv = server(&s)?;
    let http = pm_sources::plex::async_client_for(&srv, &pm_sources::guarded::TestAllow::default())?;
    let url = pm_sources::plex::track_part_url(&http, &client_id(&s), &srv, &id).await?;
    relay(&s, url, "audio/flac").await
}

/// `GET /v1/sources/plex/cover/{id}/{version}`.
pub(crate) async fn cover(
    State(s): State<Arc<NodeState>>,
    Path((id, ver)): Path<(String, String)>,
) -> Result<axum::response::Response, ApiError> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let (id, ver) = (
        pm_sources::plex::valid_id(&id)?.to_string(),
        pm_sources::plex::valid_id(&ver)?.to_string(),
    );
    let srv = server(&s)?;
    relay(
        &s,
        pm_sources::plex::upstream_cover_url(&srv, &id, &ver),
        "image/jpeg",
    )
    .await
}

// ---- connecting ----

fn save(s: &NodeState, srv: Server) -> Result<PlexView, ApiError> {
    s.library
        .lock()
        .expect("library poisoned")
        .set_setting(SETTING, &serde_json::to_string(&srv).expect("serializes"))?;
    tracing::info!(url = %srv.url, server = ?srv.server_name, "Plex connected");
    let v = pm_sources::plex::view(Some(&srv));
    s.plex.write().expect("plex").server = Some(srv);
    Ok(v)
}

/// `GET /v1/sources/plex/server`: never the token.
pub(crate) async fn get_server(State(s): State<Arc<NodeState>>) -> ApiResult<PlexView> {
    Ok(Json(pm_sources::plex::view(
        s.plex.read().expect("plex").server.as_ref(),
    )))
}

/// `PUT /v1/sources/plex/server {url, token}`: a server you reach directly.
pub(crate) async fn connect(
    State(s): State<Arc<NodeState>>,
    Json(body): Json<PlexConnect>,
) -> ApiResult<PlexView> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let srv =
        pm_sources::plex::connect_direct(&pm_sources::media_server::async_client(), &client_id(&s), body)
            .await?;
    Ok(Json(save(&s, srv)?))
}

/// `DELETE /v1/sources/plex/server`: forgets the server and its token.
pub(crate) async fn disconnect(State(s): State<Arc<NodeState>>) -> ApiResult<PlexView> {
    s.library
        .lock()
        .expect("library poisoned")
        .delete_setting(SETTING)?;
    s.plex.write().expect("plex").server = None;
    Ok(Json(pm_sources::plex::view(None)))
}

/// `POST /v1/sources/plex/pin`: starts "Sign in with Plex".
pub(crate) async fn start_pin(State(s): State<Arc<NodeState>>) -> ApiResult<PlexPin> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let (cid, tv) = {
        let p = s.plex.read().expect("plex");
        (p.client_id.clone(), p.tv_base.clone())
    };
    Ok(Json(
        pm_sources::plex::start_pin(&pm_sources::media_server::async_client(), &cid, &tv).await?,
    ))
}

/// `GET /v1/sources/plex/pin/{id}`: once approved, the node picks your server (your own
/// first) and the first connection that answers, and keeps that server's token.
pub(crate) async fn poll_pin(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<u64>,
) -> ApiResult<PlexPinStatus> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let (cid, tv) = {
        let p = s.plex.read().expect("plex");
        (p.client_id.clone(), p.tv_base.clone())
    };
    let status = pm_sources::plex::poll_pin(
        &pm_sources::media_server::async_client(),
        &cid,
        &tv,
        id,
        "signed in to Plex, but none of your servers answered from the node: connect by address and token instead",
        &pm_sources::guarded::TestAllow::default(),
    )
    .await?;
    Ok(Json(match status {
        pm_sources::plex::PinOutcome::Waiting => PlexPinStatus {
            status: "waiting".into(),
            server: pm_sources::plex::view(None),
        },
        pm_sources::plex::PinOutcome::Expired => PlexPinStatus {
            status: "expired".into(),
            server: pm_sources::plex::view(None),
        },
        pm_sources::plex::PinOutcome::Connected(srv) => PlexPinStatus {
            status: "connected".into(),
            server: save(&s, srv)?,
        },
    }))
}
