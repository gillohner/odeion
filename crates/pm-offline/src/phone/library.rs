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
    let Some(kind) = Kind::parse(&kind) else {
        return source_err(SourceError::not_found("tracks, albums, artists or playlists"));
    };
    let r = match source.as_str() {
        "tidal" => match tidal::session(&p).await {
            Ok(sess) => {
                pm_sources::tidal::library::page(&p.http, &p.tidal.v1_base, &sess, kind, q.offset, q.limit)
                    .await
            }
            Err(e) => Err(e),
        },
        "qobuz" => match qobuz::ready(&p) {
            Ok((app, sess)) => {
                pm_sources::qobuz::library::page(&p.http, &app, &sess.token, kind, q.offset, q.limit)
                    .await
                    .map_err(|e| qobuz::failed(&p, e))
            }
            Err(e) => Err(e),
        },
        _ => Err(SourceError::not_found("phone mode has TIDAL and Qobuz")),
    };
    match r {
        Ok(page) => Json(page).into_response(),
        Err(e) => source_err(e),
    }
}
