//! Internet radio: delegates directory search and station parsing to `pm_sources::radio` and
//! stores saved stations in this node's settings.

use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::Json;
use pm_zones::{Insert, QueueItem, ZoneId};
use std::sync::Arc;

pub use pm_sources::radio::{
    parse_directory, RadioSearch, Station, Stations, DEFAULT_DIRECTORY, DIRECTORY_MAX,
};

const SETTING: &str = "radio.stations";

/// The queue item that plays `station` on a node zone.
pub fn station_queue_item(st: &Station) -> QueueItem {
    let mut item = QueueItem::new(st.url.clone());
    item.title = Some(st.name.clone());
    item.artist = st.byline();
    item.album = Some("Internet radio".into());
    item
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PlayStation {
    pub zone: String,
    pub station: Station,
}

/// `GET /v1/radio/search?q=&tag=&country=&limit=`: the directory, most voted first.
pub(crate) async fn search(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<RadioSearch>,
) -> ApiResult<Stations> {
    let stations = pm_sources::radio::search_directory(
        &s.http_client(),
        DEFAULT_DIRECTORY,
        q.q.as_deref(),
        q.tag.as_deref(),
        q.country.as_deref(),
        q.limit.unwrap_or(30),
    )
    .await?;
    Ok(Json(Stations { stations }))
}

pub(crate) fn load_saved(s: &NodeState) -> Result<Vec<Station>, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    Ok(lib
        .get_setting(SETTING)?
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default())
}

pub(crate) fn store_saved(s: &NodeState, stations: &[Station]) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    lib.set_setting(
        SETTING,
        &serde_json::to_string(stations).expect("stations serialize"),
    )?;
    Ok(())
}

pub(crate) async fn saved(State(s): State<Arc<NodeState>>) -> ApiResult<Stations> {
    Ok(Json(Stations {
        stations: load_saved(&s)?,
    }))
}

/// `PUT /v1/radio/stations {station}`: save (or update) a station.
pub(crate) async fn save(State(s): State<Arc<NodeState>>, Json(st): Json<Station>) -> ApiResult<Stations> {
    if st.name.trim().is_empty() || !(st.url.starts_with("http://") || st.url.starts_with("https://")) {
        return Err(ApiError::bad_request("a station needs a name and an http(s) url"));
    }
    let st = st.with_id();
    let mut stations = load_saved(&s)?;
    stations.retain(|x| x.id != st.id && x.url != st.url);
    stations.insert(0, st);
    store_saved(&s, &stations)?;
    Ok(Json(Stations { stations }))
}

pub(crate) async fn remove(State(s): State<Arc<NodeState>>, Path(id): Path<String>) -> ApiResult<Stations> {
    let mut stations = load_saved(&s)?;
    let before = stations.len();
    stations.retain(|x| x.id != id);
    if stations.len() == before {
        return Err(ApiError::not_found(format!("station {id}")));
    }
    store_saved(&s, &stations)?;
    Ok(Json(Stations { stations }))
}

/// `POST /v1/radio/play {zone, station}`: replace the zone's queue with the station and start it.
pub(crate) async fn play(
    State(s): State<Arc<NodeState>>,
    Json(req): Json<PlayStation>,
) -> ApiResult<Enqueued> {
    let zone = s
        .zones
        .get(&ZoneId::new(&req.zone))
        .ok_or_else(|| ApiError::not_found(format!("no zone {}", req.zone)))?;
    zone.stop();
    zone.clear();
    let ids = zone.enqueue(vec![station_queue_item(&req.station)], Insert::End);
    zone.play_index(0);
    Ok(Json(Enqueued { ids }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_rows_become_stations() {
        let json = r#"[{"stationuuid":"u1","name":" FIP ","url":"http://x/pl.m3u","url_resolved":"https://icecast.radiofrance.fr/fip-hifi.aac","homepage":"https://www.fip.fr","favicon":"","codec":"AAC","bitrate":192,"country":"France","tags":"eclectic,jazz,public radio","votes":9},
                      {"stationuuid":"u2","name":"Broken","url":"rtsp://no","url_resolved":"","codec":"","bitrate":0,"country":"","tags":""},
                      {"stationuuid":"u3","name":"HLS only","url":"https://hls.example/x.m3u8","url_resolved":"https://hls.example/x.m3u8","hls":1,"codec":"AAC","bitrate":320,"country":"","tags":""}]"#;
        let st = parse_directory(json).unwrap();
        assert_eq!(st.len(), 1, "non-http and HLS streams are dropped");
        let fip = &st[0];
        let item = station_queue_item(fip);
        assert_eq!(item.uri, fip.url);
        assert_eq!(item.title.as_deref(), Some("FIP"));
        assert_eq!(
            item.artist.as_deref(),
            Some("France · eclectic, jazz, public radio")
        );
        let own = Station {
            name: "Mine".into(),
            url: "http://me/stream".into(),
            ..Default::default()
        }
        .with_id();
        assert!(own.id.starts_with("url-"));
    }
}
