//! Internet radio as a node [`StreamingService`], delegating directory, SomaFM, and Radio
//! Paradise logic to `pm_sources::radio`.

use crate::radio::{load_saved, Stations};
use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Query, State};
use axum::Json;
use std::sync::Arc;

pub use pm_sources::radio::{
    hit, parse_facets, parse_somafm, radio_paradise, Facet, Facets, DEFAULT_DIRECTORY, DEFAULT_SOMAFM,
    SOURCE_ID,
};

/// Curated stations: SomaFM, then Radio Paradise.
pub async fn curated(s: &NodeState) -> Vec<crate::radio::Station> {
    pm_sources::radio::curated(&s.http_client(), DEFAULT_SOMAFM).await
}

/// `GET /v1/radio/curated`: SomaFM's channels and Radio Paradise's.
pub(crate) async fn curated_route(State(s): State<Arc<NodeState>>) -> ApiResult<Stations> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    Ok(Json(Stations {
        stations: curated(&s).await,
    }))
}

#[derive(Debug, Clone, serde::Deserialize, Default)]
pub struct FacetQuery {
    #[serde(default)]
    pub limit: Option<u32>,
}

/// `GET /v1/radio/countries?limit=`: countries with stations, most first.
pub(crate) async fn countries(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<FacetQuery>,
) -> ApiResult<Facets> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let items = pm_sources::radio::facets(
        &s.http_client(),
        DEFAULT_DIRECTORY,
        "countries",
        q.limit.unwrap_or(250).clamp(1, 300),
    )
    .await?;
    Ok(Json(Facets { items }))
}

/// `GET /v1/radio/tags?limit=`: most used station tags.
pub(crate) async fn tags(State(s): State<Arc<NodeState>>, Query(q): Query<FacetQuery>) -> ApiResult<Facets> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let items = pm_sources::radio::facets(
        &s.http_client(),
        DEFAULT_DIRECTORY,
        "tags",
        q.limit.unwrap_or(100).clamp(1, 500),
    )
    .await?;
    Ok(Json(Facets { items }))
}

pub struct Radio;

#[async_trait::async_trait]
impl StreamingService for Radio {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play"]
    }

    fn info(&self, _s: &NodeState) -> SourceInfo {
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Internet radio".into(),
            description: "Tens of thousands of stations from radio-browser.info, SomaFM, and Radio Paradise in lossless FLAC; no account".into(),
            status: "ready".into(),
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        Ok(
            pm_sources::radio::search_source(
                &s.http_client(),
                DEFAULT_DIRECTORY,
                DEFAULT_SOMAFM,
                term,
                limit,
            )
            .await?,
        )
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        let saved = load_saved(s)?;
        let st =
            pm_sources::radio::station_by_id(&s.http_client(), DEFAULT_DIRECTORY, DEFAULT_SOMAFM, &saved, id)
                .await?;
        Ok(pm_sources::radio::item_from_station(&st))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn radio_paradise_and_facets() {
        let rp = radio_paradise();
        assert_eq!(rp.len(), 6);
        assert_eq!(
            rp.iter().filter(|s| s.codec.as_deref() == Some("FLAC")).count(),
            5
        );
        let f = parse_facets(r#"[{"name":"Switzerland","iso_3166_1":"CH","stationcount":850},{"name":"","stationcount":3},{"name":"jazz","stationcount":0}]"#).unwrap();
        assert_eq!(
            f,
            vec![Facet {
                name: "Switzerland".into(),
                code: Some("CH".into()),
                stations: 850
            }]
        );
        let h = hit(&rp[0]);
        assert_eq!((h.id.as_str(), h.kind.as_str()), ("rp:0", "track"));
    }
}
