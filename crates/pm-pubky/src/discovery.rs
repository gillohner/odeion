//! The §8.4 queries: friends' activity, tag-based discovery, trends, "who else
//! likes this recording". Pinakes ranks, Nexus hydrates (its design rule), so
//! each query is one Pinakes search and, where the caller wants it, one
//! Nexus read per card for taggers.
//!
//! Every result carries the card's URI parsed as a canonical
//! [`MusicUri`]; cards whose URI is not a music URI (a YouTube video page, a
//! label's site) are dropped, because the node cannot resolve them to a
//! playable item. Until Pinakes step 8 types every music card, the `music`
//! tag is the filter.

use crate::nexus::{NexusClient, NexusError};
use crate::pinakes::{self, Card, PinakesClient, PinakesError, SearchQuery, TagFacet};
use crate::tags_util::normal_label;
use pm_model::MusicUri;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// The label the staging seed data and the clients agree on.
pub const MUSIC_TAG: &str = "music";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiscoveredItem {
    pub uri: MusicUri,
    pub card: Card,
    /// Distinct taggers from Nexus, when hydrated.
    pub taggers: Option<u32>,
}

#[derive(Debug, thiserror::Error)]
pub enum DiscoveryError {
    #[error(transparent)]
    Pinakes(#[from] PinakesError),
    #[error(transparent)]
    Nexus(#[from] NexusError),
}

/// A page of discovered items with the cursor for the next one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiscoveryPage {
    pub items: Vec<DiscoveredItem>,
    pub cursor: Option<String>,
    pub reach_truncated: bool,
}

/// Turn cards into items, dropping the ones that are not music URIs.
pub fn items_from_cards(cards: Vec<Card>) -> Vec<DiscoveredItem> {
    cards
        .into_iter()
        .filter_map(|card| match MusicUri::parse(&card.uri) {
            Ok(uri) => Some(DiscoveredItem {
                uri,
                card,
                taggers: None,
            }),
            Err(e) => {
                tracing::debug!(uri = %card.uri, error = %e, "dropping non-music card");
                None
            }
        })
        .collect()
}

#[derive(Clone)]
pub struct Discovery {
    pinakes: PinakesClient,
    nexus: NexusClient,
}

impl Discovery {
    pub fn new(pinakes: PinakesClient, nexus: NexusClient) -> Self {
        Self { pinakes, nexus }
    }

    pub fn pinakes(&self) -> &PinakesClient {
        &self.pinakes
    }

    pub fn nexus(&self) -> &NexusClient {
        &self.nexus
    }

    async fn page(&self, query: SearchQuery) -> Result<DiscoveryPage, DiscoveryError> {
        let resp = self.pinakes.search(&query).await?;
        Ok(DiscoveryPage {
            items: items_from_cards(resp.items),
            cursor: resp.cursor,
            reach_truncated: resp.reach_truncated,
        })
    }

    /// Music links tagged by people `viewer_z32` follows, ranked by Pinakes.
    /// `reach_truncated` says the follow set was capped.
    pub async fn friends_activity(
        &self,
        viewer_z32: &str,
        limit: usize,
        cursor: Option<String>,
    ) -> Result<DiscoveryPage, DiscoveryError> {
        self.page(SearchQuery {
            reach: Some("following".into()),
            viewer: Some(viewer_z32.to_string()),
            limit: Some(limit),
            cursor,
            ..SearchQuery::tags(MUSIC_TAG)
        })
        .await
    }

    /// Music links carrying `label` (plus `music`).
    pub async fn by_tag(
        &self,
        label: &str,
        limit: usize,
        cursor: Option<String>,
    ) -> Result<DiscoveryPage, DiscoveryError> {
        let tags = if label == MUSIC_TAG {
            MUSIC_TAG.to_string()
        } else {
            format!("{MUSIC_TAG},{label}")
        };
        self.page(SearchQuery {
            tags: Some(tags),
            match_: Some("all".into()),
            limit: Some(limit),
            cursor,
            ..Default::default()
        })
        .await
    }

    /// Trending labels on music links, with the top items by recent activity.
    ///
    /// Pinakes's `from`/`to` bound an event's `start`, not when a link was
    /// tagged, so they exclude every music card (verified live: `from=now-365d`
    /// returns nothing). Until Pinakes offers a reference-time window, "trend"
    /// is the tag facet over all music links ordered by `sort=activity`, which
    /// is Pinakes's own 30-day-half-life ranking.
    pub async fn trends(&self, limit: usize) -> Result<(Vec<TagFacet>, Vec<DiscoveredItem>), DiscoveryError> {
        let resp = self
            .pinakes
            .search(&SearchQuery {
                sort: Some("activity".into()),
                facet: Some("tags".into()),
                limit: Some(limit),
                ..SearchQuery::tags(MUSIC_TAG)
            })
            .await?;
        let mut facets = resp.facets.map(|f| f.tags).unwrap_or_default();
        facets.retain(|f| f.label != MUSIC_TAG);
        Ok((facets, items_from_cards(resp.items)))
    }

    /// Every tagged link carrying this exact id on any service
    /// (`search?key=mbid:…`, also `isrc:` and `upc:`), from Pinakes's music
    /// step (answers §3). Until it ships the server answers 400, surfaced as
    /// `PinakesError::BadRequest`.
    pub async fn tagged_anywhere(&self, key: &str, limit: usize) -> Result<DiscoveryPage, DiscoveryError> {
        self.page(SearchQuery {
            key: Some(key.to_string()),
            limit: Some(limit),
            ..Default::default()
        })
        .await
    }

    /// Music ranked by tags made inside `window` (`1h`–`90d`), one song
    /// counted once across services (`collapse=group`). Music step, answers
    /// §3; 400 until it ships, so callers fall back to [`trends`](Self::trends).
    pub async fn trending(&self, window: &str, limit: usize) -> Result<DiscoveryPage, DiscoveryError> {
        self.trending_of("MusicRecording", window, limit).await
    }

    /// A chart of one type: `MusicRecording` (tracks) or `MusicAlbum`.
    pub async fn trending_of(
        &self,
        type_: &str,
        window: &str,
        limit: usize,
    ) -> Result<DiscoveryPage, DiscoveryError> {
        self.page(SearchQuery {
            limit: Some(limit),
            ..SearchQuery::trending(type_, window)
        })
        .await
    }

    /// The card plus details (facts, the full `also_on`) for a canonical URL.
    pub async fn resource_for(&self, url: &str) -> Result<Option<pinakes::ResourceDetail>, DiscoveryError> {
        Ok(self.pinakes.resource_by_uri(url).await?)
    }

    /// Single-attempt `resource_for`: never sleeps on `429`/`503` and surfaces `Retry-After`.
    pub async fn resource_for_once(
        &self,
        url: &str,
    ) -> Result<Option<pinakes::ResourceDetail>, DiscoveryError> {
        Ok(self.pinakes.resource_by_uri_once(url).await?)
    }

    /// Who tagged this recording: distinct taggers from Nexus, `None` if the
    /// link is not indexed there. Joins by the card's URL, never by a
    /// Pinakes id (answers §5).
    pub async fn who_else_likes(&self, uri: &MusicUri) -> Result<Option<Vec<String>>, DiscoveryError> {
        match self.nexus.resource_by_uri(&uri.to_url()).await {
            Ok(view) => {
                let mut users: Vec<String> = view.tags.into_iter().flat_map(|t| t.taggers).collect();
                users.sort_unstable();
                users.dedup();
                Ok(Some(users))
            }
            Err(NexusError::NotFound) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReachTag {
    pub label: String,
    pub origin: &'static str,
    pub count: usize,
    pub by: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourcedReachTag {
    pub tag: ReachTag,
    /// Which target level this came from: `"song"`, `"album"`, or `"artist"`.
    pub from: &'static str,
}

/// Tags on `url` from people `viewer` follows (`following`) and their 2-hop Web of Trust (`network`).
/// Only people confirmed in `/v1/user/{viewer}/reach-set?depth=2` are included in `network`; when the
/// reach-set route returns 404 or fails, `network` is empty while `following` still comes through.
pub async fn suggest_reach_tags(
    nexus: &NexusClient,
    url: &str,
    viewer: &str,
) -> (Vec<ReachTag>, Vec<ReachTag>) {
    let all = suggest_reach_tags_for(nexus, &[("song", url)], viewer).await;
    let mut following = Vec::new();
    let mut network = Vec::new();
    for item in all {
        if item.tag.origin == "following" {
            following.push(item.tag);
        } else {
            network.push(item.tag);
        }
    }
    (following, network)
}

/// Fetch reach tags across multiple target URIs (`("song", uri)`, `("album", uri)`, `("artist", uri)`)
/// in one batched Nexus call.
pub async fn suggest_reach_tags_for(
    nexus: &NexusClient,
    targets: &[(&'static str, &str)],
    viewer: &str,
) -> Vec<SourcedReachTag> {
    let viewer = viewer.trim_start_matches("pubky");
    let uris: Vec<String> = targets.iter().map(|(_, u)| (*u).to_string()).collect();
    if uris.is_empty() {
        return Vec::new();
    }
    let views: Vec<crate::nexus::ResourceView> = match nexus.resources_by_uris(&uris, Some(viewer)).await {
        Ok(vs) => vs,
        Err(NexusError::RouteUnavailable) => {
            if let Some(u) = uris.first() {
                nexus.resource_by_uri(u).await.into_iter().collect()
            } else {
                Vec::new()
            }
        }
        Err(_) => Vec::new(),
    };
    let mut people: Vec<String> = views
        .iter()
        .flat_map(|v| v.tags.iter().flat_map(|t| t.taggers.iter().cloned()))
        .collect();
    people.sort();
    people.dedup();
    people.retain(|p| p != viewer);
    people.truncate(500);
    if people.is_empty() {
        return Vec::new();
    }
    let (users_res, reach_res) = tokio::join!(
        nexus.users_by_ids(&people, Some(viewer)),
        nexus.cached_reach_set(viewer, 2)
    );
    let followed: HashSet<String> = users_res
        .unwrap_or_default()
        .into_iter()
        .filter(|u| u.relationship.as_ref().is_some_and(|r| r.following))
        .map(|u| u.details.id)
        .collect();
    let reach_set: HashSet<String> = reach_res
        .map(|rs| rs.authors.into_iter().collect())
        .unwrap_or_default();

    let by_uri: std::collections::HashMap<&str, &crate::nexus::ResourceView> =
        views.iter().map(|v| (v.resource.uri.as_str(), v)).collect();
    let mut out = Vec::new();
    for &(from, target_uri) in targets {
        let Some(view) = by_uri.get(target_uri).copied().or_else(|| {
            views
                .iter()
                .find(|v| v.resource.uri.trim_end_matches('/') == target_uri.trim_end_matches('/'))
        }) else {
            continue;
        };
        let mut following = Vec::new();
        let mut network = Vec::new();
        for t in &view.tags {
            let Ok(label) = normal_label(&t.label) else {
                continue;
            };
            let fol_by: Vec<String> = t
                .taggers
                .iter()
                .filter(|k| followed.contains(*k))
                .cloned()
                .collect();
            if !fol_by.is_empty() {
                following.push(ReachTag {
                    label,
                    origin: "following",
                    count: fol_by.len(),
                    by: fol_by.into_iter().take(3).collect(),
                });
                continue;
            }
            let net_by: Vec<String> = t
                .taggers
                .iter()
                .filter(|k| *k != viewer && reach_set.contains(*k))
                .cloned()
                .collect();
            if !net_by.is_empty() {
                network.push(ReachTag {
                    label,
                    origin: "network",
                    count: net_by.len(),
                    by: net_by.into_iter().take(3).collect(),
                });
            }
        }
        let cmp = |a: &ReachTag, b: &ReachTag| b.count.cmp(&a.count).then_with(|| a.label.cmp(&b.label));
        following.sort_by(cmp);
        network.sort_by(cmp);
        for tag in following.into_iter().chain(network) {
            out.push(SourcedReachTag { tag, from });
        }
    }
    out
}

/// Someone who tagged a network item.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Tagger {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Their labels on it, in the tags' canonical (sorted) order.
    pub labels: Vec<String>,
}

/// Authors confirmed in `reach` (`following`, `friends`, or `wot`), or `None` for `all`.
pub async fn in_reach_authors(
    nexus: &NexusClient,
    ids: &[String],
    reach: &str,
    viewer: Option<&str>,
) -> Option<HashSet<String>> {
    match (reach, viewer) {
        ("following" | "friends", Some(me)) => {
            if ids.is_empty() {
                return Some(HashSet::new());
            }
            let mut uniq: Vec<String> = ids.to_vec();
            uniq.sort();
            uniq.dedup();
            uniq.truncate(500);
            let users = tokio::time::timeout(
                std::time::Duration::from_secs(4),
                nexus.users_by_ids(&uniq, Some(me)),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
            Some(
                users
                    .into_iter()
                    .filter(|u| {
                        u.relationship
                            .as_ref()
                            .is_some_and(|rel| rel.following && (reach == "following" || rel.followed_by))
                    })
                    .map(|u| u.details.id)
                    .collect(),
            )
        }
        ("wot", Some(me)) => {
            let set = tokio::time::timeout(std::time::Duration::from_secs(4), nexus.cached_reach_set(me, 2))
                .await
                .ok()
                .and_then(Result::ok)
                .map(|rs| rs.authors.into_iter().collect())
                .unwrap_or_default();
            Some(set)
        }
        _ => None,
    }
}

/// Display names for a set of Pubky keys, in one Nexus call.
pub async fn resolve_tagger_names(
    nexus: &NexusClient,
    keys: &[String],
    viewer: Option<&str>,
) -> std::collections::HashMap<String, String> {
    let mut uniq: Vec<String> = keys.to_vec();
    uniq.sort();
    uniq.dedup();
    if uniq.is_empty() {
        return Default::default();
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        nexus.users_by_ids(&uniq, viewer),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default()
    .into_iter()
    .filter(|u| !u.details.name.trim().is_empty())
    .map(|u| (u.details.id, u.details.name))
    .collect()
}

/// Whether a Pubky viewer follows anyone, follows nobody, or has no Nexus profile yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerFollowState {
    FollowsSomeone,
    FollowsNobody,
    UserNotFound,
}

/// Plain user-facing message for a Nexus failure, logging `ctx` at warn level.
pub fn clean_nexus_error(ctx: &str, err: &NexusError) -> String {
    tracing::warn!("{ctx}: {err}");
    if matches!(
        err,
        NexusError::RateLimited(_) | NexusError::Status { status: 429, .. }
    ) {
        "Pubky is busy (429). Wait a minute.".into()
    } else if matches!(err, NexusError::Transport(e) if e.is_timeout()) {
        "Pubky did not answer in time.".into()
    } else {
        "Pubky did not answer.".into()
    }
}

/// Check whether `me` follows anyone on Pubky, treating a local follow as positive without hitting Nexus.
pub async fn viewer_follow_state(
    nexus: &NexusClient,
    me: &str,
    has_local_follow: bool,
    wait: std::time::Duration,
) -> Result<ViewerFollowState, String> {
    if has_local_follow {
        return Ok(ViewerFollowState::FollowsSomeone);
    }
    match tokio::time::timeout(wait, nexus.user(me, None)).await {
        Ok(Ok(u)) if u.counts.following > 0 => Ok(ViewerFollowState::FollowsSomeone),
        Ok(Ok(_)) => Ok(ViewerFollowState::FollowsNobody),
        Ok(Err(NexusError::NotFound)) => Ok(ViewerFollowState::UserNotFound),
        Ok(Err(e)) => Err(clean_nexus_error("nexus viewer follow count", &e)),
        Err(_) => Err("Pubky did not answer in time.".into()),
    }
}

/// Honest empty-collection note for `reach = "wot"`, returning `Err` on transient Nexus failures
/// so callers do not cache an unverified empty answer.
pub async fn empty_wot_note(
    nexus: &NexusClient,
    me: &str,
    has_local_follow: bool,
    wait: std::time::Duration,
) -> Result<String, String> {
    match viewer_follow_state(nexus, me, has_local_follow, wait).await? {
        ViewerFollowState::FollowsSomeone => Ok("Your network has no music with these tags yet.".to_string()),
        ViewerFollowState::FollowsNobody => Ok("This account follows nobody on Pubky yet.".to_string()),
        ViewerFollowState::UserNotFound => {
            Ok("This account isn\u{2019}t on pubky.app yet (Nexus: user not found).".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pm_model::MusicEntity;

    fn card(uri: &str, type_: &str) -> Card {
        serde_json::from_value(serde_json::json!({ "id": "x", "uri": uri, "status": "ok", "type": type_ }))
            .unwrap()
    }

    #[test]
    fn drops_non_music_uris_and_keeps_order() {
        let items = items_from_cards(vec![
            card(
                "https://open.spotify.com/track/2Foc5Q5nqNiosCNqttzHof",
                "MusicRecording",
            ),
            card("https://luma.com/376whqyw", "Event"),
            card(
                "https://musicbrainz.org/artist/056e4f3e-d505-4dad-8ec1-d04f521cbb56",
                "MusicGroup",
            ),
            card("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "VideoObject"),
        ]);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].uri.entity(), Some(MusicEntity::Recording));
        assert_eq!(items[1].uri.entity(), Some(MusicEntity::Artist));
        assert_eq!(
            items[2].uri.entity(),
            None,
            "a youtube watch page is kept but untyped"
        );
        assert!(items.iter().all(|i| i.taggers.is_none()));
    }
}
