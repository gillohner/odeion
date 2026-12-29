//! The Internet Archive audio collections (`pm_sources::archive` shared with phone mode).

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::ApiError;
use pm_zones::QueueItem;

pub use pm_sources::archive::{parse_item, parse_search, restricted_reason, SOURCE_ID};

fn base(s: &NodeState) -> String {
    s.archive_base
        .read()
        .expect("archive base")
        .trim_end_matches('/')
        .to_string()
}

/// The Internet Archive as a [`StreamingService`].
pub struct InternetArchive;

#[async_trait::async_trait]
impl StreamingService for InternetArchive {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play"]
    }

    fn info(&self, _s: &NodeState) -> SourceInfo {
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Internet Archive".into(),
            description: "Live Music Archive, netlabels and public-domain recordings; no account needed"
                .into(),
            status: "ready".into(),
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        Ok(pm_sources::archive::search(&s.http_client(), &base(s), term, limit).await?)
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        let b = base(s);
        if let Some(tok) = id.strip_prefix("track:") {
            let (item_id, file) = pm_sources::archive::parse_track_token(tok)
                .ok_or_else(|| pm_sources::SourceError::bad_request("bad Archive track link"))?;
            let (mut it, files) =
                pm_sources::archive::item_with_files(&s.http_client(), &b, &item_id).await?;
            let idx = files
                .iter()
                .position(|f| f == &file)
                .ok_or_else(|| pm_sources::SourceError::not_found(format!("no track {file} in {item_id}")))?;
            let tr = it.tracks.swap_remove(idx);
            it.title = tr.title.clone();
            it.url = pm_sources::archive::stream_url(pm_sources::archive::DEFAULT_BASE, &item_id, &file);
            it.tracks = vec![tr];
            return Ok(it);
        }
        let item_id = id.strip_prefix("album:").unwrap_or(id);
        Ok(pm_sources::archive::item(&s.http_client(), &b, item_id).await?)
    }
}

/// The queue item that streams `track` of `item`.
pub fn queue_item(track: &SourceTrack, item: &SourceItem) -> QueueItem {
    let mut q = QueueItem::new(track.url.clone());
    q.title = Some(track.title.clone());
    q.artist = track.artist.clone().or_else(|| item.creator.clone());
    q.album = track
        .album
        .clone()
        .or_else(|| (!item.id.starts_with("track:") && item.source != "audius").then(|| item.title.clone()));
    q.duration_ms = track.duration_ms;
    q.image = track.image.clone().or_else(|| item.image.clone());
    q
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_item_copies_track_and_item_metadata() {
        let item = SourceItem {
            source: SOURCE_ID.into(),
            id: "gd1977".into(),
            title: "Barton Hall".into(),
            creator: Some("Grateful Dead".into()),
            year: Some(1977),
            description: None,
            licence: None,
            image: Some("https://archive.org/services/img/gd1977".into()),
            url: "https://archive.org/details/gd1977".into(),
            tracks: Vec::new(),
            library_album_id: None,
            ..Default::default()
        };
        let track = SourceTrack {
            title: "Loser".into(),
            track_no: Some(2),
            disc_no: None,
            duration_ms: Some(460_000),
            format: "VBR MP3".into(),
            url: "https://archive.org/download/gd1977/loser.mp3".into(),
            artist: None,
            ..SourceTrack::default()
        };
        let q = queue_item(&track, &item);
        assert_eq!(q.album.as_deref(), Some("Barton Hall"));
        assert_eq!(q.artist.as_deref(), Some("Grateful Dead"));
    }
}
