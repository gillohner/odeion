//! Radio after a streaming song ("keep playing"): when a zone with radio on runs out of queue and
//! its last song is a TIDAL or Qobuz one, more music in its vein is queued, each pick with one
//! short reason (shown under its title). With the account of whoever queued that song, never
//! anyone else's.
//!
//! - TIDAL: the service's own track radio (`/tracks/{id}/relationships/radio` with the official
//!   sign-in, which answers on this node's probe; else the full-tracks session's `/tracks/{id}/
//!   radio`, as python-tidal reads it).
//! - Qobuz (no radio of its own here): more by the song's artist, from the person's Qobuz.
//!
//! A library song keeps going with similar library songs (`state::continue_radio`).

use crate::accounts::{Who, ASKING};
use crate::state::NodeState;
use pm_sources::types::SourceHit;
use pm_zones::{QueueItem, Zone};
use std::sync::Arc;

/// How many songs one round of radio adds.
const PICKS: usize = 15;

/// A pick as a queue item, for `by` (whose sign-in plays it), with its reason.
fn item_of(h: &SourceHit, by: &Option<String>, reason: &str) -> Option<QueueItem> {
    let mut it = QueueItem::new(h.uri.clone()?);
    it.title = Some(h.title.clone());
    it.artist = h.creator.clone();
    it.duration_ms = h.duration_ms;
    it.image = h.image.clone();
    it.by = by.clone();
    it.reason = Some(reason.to_string());
    Some(it)
}

/// The quoted title of the song radio goes on from.
fn after(last: &QueueItem) -> String {
    match last.title.as_deref().filter(|t| !t.is_empty()) {
        Some(t) => format!("“{t}”"),
        None => "the last song".into(),
    }
}

/// TIDAL's radio for track `id`, for whoever is asking.
pub(crate) async fn tidal_radio(s: &NodeState, id: &str) -> Vec<SourceHit> {
    let who = crate::accounts::asking();
    if crate::tidal::load_user(s, &who).is_some() {
        let cc = crate::tidal::country(s);
        let Ok(v) = crate::tidal::get_json(
            s,
            &format!("/tracks/{id}/relationships/radio"),
            &[("countryCode", cc.clone())],
        )
        .await
        else {
            return Vec::new();
        };
        let Some(mix) = v["data"][0]["id"].as_str().map(str::to_string) else {
            return Vec::new();
        };
        let Ok(ids) = crate::service_library::playlist_track_ids(s, &mix, &cc).await else {
            return Vec::new();
        };
        let mut hits = Vec::new();
        for chunk in ids.iter().take(PICKS + 5).collect::<Vec<_>>().chunks(20) {
            let chunk: Vec<String> = chunk.iter().map(|x| x.to_string()).collect();
            if let Ok((h, _)) = crate::tidal::track_hits(s, &chunk).await {
                hits.extend(h);
            }
        }
        return hits;
    }
    match crate::tidal_unofficial::session_of(s, &who).await {
        Some(sess) => {
            let v1 = crate::tidal::endpoints(s).v1_base;
            pm_sources::tidal::library::track_radio(&s.http_client(), &v1, &sess, id, PICKS as u32 + 5)
                .await
                .unwrap_or_default()
        }
        None => Vec::new(),
    }
}

/// More by `artist` from the person's Qobuz.
pub(crate) async fn qobuz_more_by(s: &NodeState, artist: &str) -> Vec<SourceHit> {
    let Ok((app, sess)) = crate::qobuz::ready(s, &crate::accounts::asking()) else {
        return Vec::new();
    };
    let want = artist.to_lowercase();
    pm_sources::qobuz::search(&s.http_client(), &app, &sess.token, artist, 40)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|h| h.kind == "track")
        .filter(|h| {
            h.creator
                .as_deref()
                .is_some_and(|c| c.to_lowercase().contains(&want))
        })
        .collect()
}

/// Queue more after `last`, a TIDAL or Qobuz song, on `zone` (radio on, queue ended); `queued`:
/// the URIs already in the queue (not picked again).
pub(crate) async fn continue_after_service_song(
    node: Arc<NodeState>,
    zone: Arc<Zone>,
    last: QueueItem,
    queued: Vec<String>,
) {
    let who = Who::of_item_in(&last, &node.library.lock().expect("library poisoned"));
    if who == Who::Nobody {
        return;
    }
    let last2 = last.clone();
    let picks: Vec<QueueItem> = ASKING
        .scope(who, async move {
            let (hits, reason) = if let Some(id) = last2.uri.strip_prefix(crate::tidal::TRACK_URI_PREFIX) {
                (
                    tidal_radio(&node, id).await,
                    format!("TIDAL radio after {}", after(&last2)),
                )
            } else if last2.uri.starts_with(crate::qobuz::TRACK_URI_PREFIX) {
                match last2.artist.as_deref().filter(|a| !a.is_empty()) {
                    Some(a) => (qobuz_more_by(&node, a).await, format!("More by {a}")),
                    None => (Vec::new(), String::new()),
                }
            } else {
                (Vec::new(), String::new())
            };
            let mut seen: std::collections::HashSet<String> = queued.into_iter().collect();
            hits.iter()
                .filter(|h| h.uri.as_ref().is_some_and(|u| seen.insert(u.clone())))
                .filter_map(|h| item_of(h, &last2.by, &reason))
                .take(PICKS)
                .collect()
        })
        .await;
    // The zone may have moved on meanwhile (a new queue, a Stop and Play): check the live queue
    // lock as well as transport state so a recent clear/replace is never missed while the engine
    // thread catches up.
    let st = zone.state();
    let q = zone.queue();
    if picks.is_empty() || !st.radio || q.last().map(|q| q.id) != Some(last.id) || st.now_playing.is_some() {
        return;
    }
    let start = q.len();
    tracing::info!(zone = %zone.id(), added = picks.len(), "radio: continuing after a streaming song");
    if zone.enqueue(picks, pm_zones::Insert::End).is_empty() {
        return;
    }
    zone.play_index(start);
}
