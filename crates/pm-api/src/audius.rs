//! Audius (`pm_sources::audius` shared with phone mode).

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::ApiError;

pub use pm_sources::audius::{PERMALINK, SOURCE_ID};

fn configured(s: &NodeState) -> String {
    s.audius_base.read().expect("audius base").clone()
}

pub struct Audius;

#[async_trait::async_trait]
impl StreamingService for Audius {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play"]
    }

    fn info(&self, _s: &NodeState) -> SourceInfo {
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Audius".into(),
            description: "Independent artists on a decentralised platform; streams without an account".into(),
            status: "ready".into(),
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        Ok(pm_sources::audius::search(&s.http_client(), &configured(s), term, limit).await?)
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        Ok(pm_sources::audius::item(&s.http_client(), &configured(s), id).await?)
    }
}
