//! Pubky profiles (STEWARD-UX-PEOPLE.md; not the node's own users, which are `people.rs`): the faces of who tagged something, and a page per
//! person. A profile is the person's own profile, read through Nexus, or straight from their
//! homeserver when Nexus doesn't know them yet: the social v1 `/pub/social/v1/profile.json` first,
//! then the older `/pub/pubky.app/profile.json`. The node never writes a profile of its own.
//! Following writes the social v1 follow (`/pub/social/v1/follows/<id>.json`) and, until Nexus
//! indexes v1 follows, the older `/pub/pubky.app/follows/<id>` that pubky.app and Nexus read today;
//! unfollowing removes both.

use crate::search::SearchHit;
use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::Json;
use pm_pubky::nexus::{NexusError, UserView};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Profiles are kept an hour, avatars a day.
const PROFILE_TTL: Duration = Duration::from_secs(3600);
const AVATAR_TTL: Duration = Duration::from_secs(86_400);

pub use pm_sources::types::PersonCard;

/// `GET /v1/profiles/<id>`: the profile page.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PersonPage {
    #[serde(flatten)]
    pub card: PersonCard,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default)]
    pub links: Vec<pm_pubky::nexus::UserLink>,
    #[serde(default)]
    pub followed_by: bool,
    #[serde(default)]
    pub followers: u64,
    #[serde(default)]
    pub following_count: u64,
    /// Their profile on pubky.app (editing a profile stays there).
    pub profile_url: String,
    /// The music they tagged publicly: labels with how often, most used first.
    #[serde(default)]
    pub tags: Vec<(String, i64)>,
    /// What they tagged most recently (Pinakes, `author=<id>`).
    #[serde(default)]
    pub tagged: Vec<SearchHit>,
    /// Set when reading their tagged music from Pinakes failed or timed out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tagged_error: Option<String>,
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 52 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// `abcd…wxyz`: a key as people read it.
pub(crate) fn short(id: &str) -> String {
    if id.len() > 10 {
        format!("{}…{}", &id[..4], &id[id.len() - 4..])
    } else {
        id.to_string()
    }
}

/// Profiles by `(viewer, key)`, with when they were asked (`None`: Nexus doesn't know them).
pub(crate) type ProfileCache = Mutex<HashMap<(Option<String>, String), (Instant, Option<UserView>)>>;
/// Homeserver-only profile cache (5 min TTL) used when Nexus is down (`follow_known = false`).
pub(crate) type HsProfileCache = Mutex<HashMap<String, (Instant, Option<UserView>)>>;

const HS_PROFILE_TTL: Duration = Duration::from_secs(300);
/// How long a listener's view of people is kept: they follow elsewhere, and the node isn't told.
const OTHERS_TTL: Duration = Duration::from_secs(300);
const NEXUS_FAIL_TTL: Duration = Duration::from_secs(30);

pub(crate) const OWNER_MUST_SET_CONTACT: &str =
    "The node’s owner hasn’t set the upstream contact in Settings yet.";

fn nexus_recently_failed(s: &NodeState) -> bool {
    let mut g = s.nexus_failed_at.lock().expect("nexus_failed_at");
    match *g {
        Some(at) if at.elapsed() < NEXUS_FAIL_TTL => true,
        Some(_) => {
            *g = None;
            false
        }
        None => false,
    }
}

fn mark_nexus_failed(s: &NodeState) {
    *s.nexus_failed_at.lock().expect("nexus_failed_at") = Some(Instant::now());
}

fn clear_nexus_failed(s: &NodeState) {
    *s.nexus_failed_at.lock().expect("nexus_failed_at") = None;
}

pub(crate) fn invalidate_cache(s: &NodeState) {
    s.profile_cache.lock().expect("profiles").clear();
    s.hs_profile_cache.lock().expect("hs_profiles").clear();
    clear_nexus_failed(s);
}

fn me(s: &NodeState) -> Option<String> {
    s.sync_handle()
        .map(|h| h.z32().to_string())
        .or_else(|| s.test_owner_z32())
}

/// Whose relationship a request is answered with, and whether that is the owner's own: a listener
/// gets theirs, a caller without an account none.
fn viewer(s: &NodeState) -> (Option<String>, bool) {
    match crate::accounts::asking() {
        crate::accounts::Who::Owner => (me(s), true),
        who => (who.by().map(|k| crate::sync::raw_key(&k).to_string()), false),
    }
}

/// Follows made on this node win over Nexus for a while (Nexus indexes them a little later).
/// Keyed by `profiles.follow.<viewer_z32>.<target_id>`; legacy keys without `<viewer>.` are ignored.
const FOLLOW_KEY: &str = "profiles.follow.";

fn parse_follow_val(v: &str) -> Option<bool> {
    let (on, at) = v.split_once(':')?;
    let at: i64 = at.parse().ok()?;
    (pm_library::db::now_unix() - at < 3600).then_some(on == "1")
}

fn local_follow(s: &NodeState, viewer: &str, id: &str) -> Option<bool> {
    let viewer = viewer.trim_start_matches("pubky");
    if viewer.is_empty() {
        return None;
    }
    let v = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(&format!("{FOLLOW_KEY}{viewer}.{id}"))
        .ok()
        .flatten()?;
    parse_follow_val(&v)
}

pub(crate) fn has_fresh_local_follow(s: &NodeState, viewer: &str) -> bool {
    let viewer = viewer.trim_start_matches("pubky");
    if viewer.is_empty() {
        return false;
    }
    let prefix = format!("{FOLLOW_KEY}{viewer}.");
    s.library
        .lock()
        .expect("library poisoned")
        .settings_with_prefix(&prefix)
        .map(|v| v.iter().any(|(_, val)| parse_follow_val(val) == Some(true)))
        .unwrap_or(false)
}

/// Profiles for these people, batched and cached (one Nexus call for the ones not cached).
async fn views(s: &NodeState, ids: &[String]) -> HashMap<String, Option<UserView>> {
    views_from(s, ids, true, me(s)).await.0
}

#[cfg(test)]
pub(crate) fn cache_view(s: &NodeState, id: &str, v: Option<UserView>) {
    s.profile_cache
        .lock()
        .expect("profiles")
        .insert((None, id.to_string()), (Instant::now(), v));
}

/// [`views`], asking the homeservers of people Nexus doesn't know only when `direct`; without it a
/// miss isn't cached (a later full lookup still reads their profile). Returns `(views, from_cache, nexus_ok)`
/// and never writes failed Nexus lookups into `s.profile_cache`. The relationship in them is
/// `viewer`'s. Only the owner follows through this node, so anyone else's is asked again sooner.
async fn views_from(
    s: &NodeState,
    ids: &[String],
    direct: bool,
    viewer: Option<String>,
) -> (
    HashMap<String, Option<UserView>>,
    std::collections::HashSet<String>,
    bool,
) {
    let ttl = if viewer == me(s) { PROFILE_TTL } else { OTHERS_TTL };
    let mut out = HashMap::new();
    let mut from_cache = std::collections::HashSet::new();
    let mut missing = Vec::new();
    {
        let cache = s.profile_cache.lock().expect("profiles");
        for id in ids {
            match cache.get(&(viewer.clone(), id.clone())) {
                Some((at, v)) if at.elapsed() < ttl => {
                    out.insert(id.clone(), v.clone());
                    from_cache.insert(id.clone());
                }
                _ => missing.push(id.clone()),
            }
        }
    }
    if missing.is_empty() {
        return (out, from_cache, true);
    }
    let Some(d) = s.discovery() else {
        // No contact configured: answer at once with short keys, no homeserver reads (`f N4`).
        for id in missing {
            out.insert(id, None);
        }
        return (out, from_cache, false);
    };
    let recent_fail = nexus_recently_failed(s);
    let (got, nexus_ok) = if recent_fail {
        (Vec::new(), false)
    } else {
        match tokio::time::timeout(
            Duration::from_secs(4),
            d.nexus().users_by_ids(&missing, viewer.as_deref()),
        )
        .await
        {
            Ok(Ok(v)) => {
                clear_nexus_failed(s);
                (v, true)
            }
            Ok(Err(_)) | Err(_) => {
                mark_nexus_failed(s);
                (Vec::new(), false)
            }
        }
    };
    // People Nexus doesn't know (or when Nexus failed): use short hs_profile_cache (5m)
    // before reading their own homeservers so callers don't stall on every request (`f N4`, `f M3`).
    let mut from_hs_map: HashMap<String, Option<UserView>> = HashMap::new();
    let mut to_read_hs = Vec::new();
    let need_hs: Vec<String> = missing
        .iter()
        .filter(|id| direct && !got.iter().any(|u| u.details.id == **id))
        .cloned()
        .collect();
    if !need_hs.is_empty() {
        if !nexus_ok {
            let hs_cache = s.hs_profile_cache.lock().expect("hs_profiles");
            for id in need_hs {
                match hs_cache.get(&id) {
                    Some((at, v)) if at.elapsed() < HS_PROFILE_TTL => {
                        from_hs_map.insert(id, v.clone());
                    }
                    _ if !recent_fail && to_read_hs.len() < 12 => to_read_hs.push(id),
                    _ => {}
                }
            }
        } else {
            to_read_hs = need_hs.into_iter().take(12).collect();
        }
    }
    let from_hs: Vec<(String, Option<UserView>)> =
        futures_util::future::join_all(to_read_hs.into_iter().map(|id| async move {
            let v = profile_from_homeserver(s, &id).await;
            (id, v)
        }))
        .await;
    if !nexus_ok && !from_hs.is_empty() {
        let mut hs_cache = s.hs_profile_cache.lock().expect("hs_profiles");
        if hs_cache.len() > 500 {
            hs_cache.retain(|_, (at, _)| at.elapsed() < HS_PROFILE_TTL);
            if hs_cache.len() > 500 {
                hs_cache.clear();
            }
        }
        for (id, v) in &from_hs {
            hs_cache.insert(id.clone(), (Instant::now(), v.clone()));
        }
    }
    for (id, v) in from_hs {
        from_hs_map.insert(id, v);
    }
    let mut cache = s.profile_cache.lock().expect("profiles");
    for id in missing {
        let from_nexus = got.iter().find(|u| u.details.id == id).cloned();
        let v = from_nexus.clone().or_else(|| from_hs_map.remove(&id).flatten());
        if nexus_ok && (direct || from_nexus.is_some()) {
            cache.insert((viewer.clone(), id.clone()), (Instant::now(), v.clone()));
        }
        out.insert(id, v);
    }
    (out, from_cache, nexus_ok)
}

fn card(s: &NodeState, id: &str, v: Option<&UserView>, me: Option<&str>) -> PersonCard {
    card_for_user(s, id, v, me, true, true)
}

fn card_for_user(
    s: &NodeState,
    id: &str,
    v: Option<&UserView>,
    viewer: Option<&str>,
    is_owner: bool,
    nexus_ok: bool,
) -> PersonCard {
    let local = if is_owner {
        viewer.and_then(|vkey| local_follow(s, vkey, id))
    } else {
        None
    };
    let follow_known = local.is_some() || nexus_ok;
    let following = local
        .or_else(|| {
            nexus_ok
                .then(|| v.and_then(|u| u.relationship.as_ref()).map(|r| r.following))
                .flatten()
        })
        .unwrap_or(false);
    PersonCard {
        id: id.to_string(),
        name: v
            .map(|u| u.details.name.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| short(id)),
        avatar: v
            .filter(|u| u.details.image.is_some())
            .map(|_| format!("/v1/profiles/{id}/avatar")),
        you: viewer == Some(id),
        following,
        known: v.is_some(),
        follow_known,
    }
}

#[derive(Debug)]
pub(crate) struct CardsLookup {
    pub cards: HashMap<String, PersonCard>,
    pub error: Option<String>,
}

/// Viewer-scoped card + follow resolution: distinguishes `Following` / `NotFollowing` from
/// `Unknown` (`error: Some(...)`, `follow_known: false`, never cached) when Nexus fails, times out,
/// or is unconfigured (Rule 1).
pub(crate) async fn cards_for_viewer_checked(
    s: &NodeState,
    ids: &[String],
    viewer: Option<&str>,
) -> CardsLookup {
    let ids: Vec<String> = ids
        .iter()
        .filter(|id| valid_id(id))
        .cloned()
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();
    if ids.is_empty() {
        return CardsLookup {
            cards: HashMap::new(),
            error: None,
        };
    }
    let owner_key = me(s);
    let is_owner = viewer.is_some() && viewer == owner_key.as_deref();
    let viewer_key = viewer.map(|k| k.trim_start_matches("pubky").to_string());
    let mut cached_views: HashMap<String, Option<UserView>> = HashMap::new();
    let mut missing = Vec::new();
    if is_owner {
        let cache = s.profile_cache.lock().expect("profiles");
        for id in &ids {
            match cache.get(&(viewer_key.clone(), id.clone())) {
                Some((at, v)) if at.elapsed() < PROFILE_TTL => {
                    cached_views.insert(id.clone(), v.clone());
                }
                _ => missing.push(id.clone()),
            }
        }
    } else {
        missing = ids.clone();
    }

    let mut error = None;
    let nexus_ok = if missing.is_empty() {
        true
    } else {
        match s.discovery() {
            Some(d) => {
                match tokio::time::timeout(Duration::from_secs(4), d.nexus().users_by_ids(&missing, viewer))
                    .await
                {
                    Ok(Ok(got)) => {
                        clear_nexus_failed(s);
                        let by_id: HashMap<String, UserView> =
                            got.into_iter().map(|u| (u.details.id.clone(), u)).collect();
                        if is_owner {
                            let mut cache = s.profile_cache.lock().expect("profiles");
                            for id in &missing {
                                if let Some(v) = by_id.get(id) {
                                    cache.insert(
                                        (viewer_key.clone(), id.clone()),
                                        (Instant::now(), Some(v.clone())),
                                    );
                                }
                            }
                        }
                        for id in missing {
                            cached_views.insert(id.clone(), by_id.get(&id).cloned());
                        }
                        true
                    }
                    Ok(Err(e)) => {
                        mark_nexus_failed(s);
                        tracing::warn!("nexus users_by_ids failed: {e}");
                        error = Some("Pubky did not answer.".into());
                        false
                    }
                    Err(_) => {
                        mark_nexus_failed(s);
                        error = Some("Pubky did not answer in time.".into());
                        false
                    }
                }
            }
            None => {
                error = Some("Set the upstream contact in Settings to load profiles from Pubky.".into());
                false
            }
        }
    };

    let cards = ids
        .into_iter()
        .map(|id| {
            let v = cached_views.get(&id).and_then(|o| o.as_ref());
            let c = card_for_user(s, &id, v, viewer, is_owner, nexus_ok || v.is_some());
            (id, c)
        })
        .collect();
    CardsLookup { cards, error }
}

#[cfg(test)]
pub(crate) async fn cards_for_viewer(
    s: &NodeState,
    ids: &[String],
    viewer: Option<&str>,
) -> HashMap<String, PersonCard> {
    cards_for_viewer_checked(s, ids, viewer).await.cards
}

/// The cards of these people (cached, else one Nexus call), for those it knows.
pub(crate) async fn known_cards(s: &NodeState, ids: &[String]) -> HashMap<String, PersonCard> {
    let ids: Vec<String> = ids.iter().filter(|id| valid_id(id)).cloned().collect();
    let me = me(s);
    views(s, &ids)
        .await
        .into_iter()
        .filter_map(|(id, v)| {
            let v = v?;
            Some((id.clone(), card(s, &id, Some(&v), me.as_deref())))
        })
        .collect()
}

#[derive(Debug, Deserialize)]
pub struct PeopleQuery {
    /// Comma-separated z32 keys (up to 50).
    pub ids: String,
}

/// `GET /v1/profiles?ids=a,b`: the people behind tag chips, in the order asked.
pub(crate) async fn list(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<PeopleQuery>,
) -> ApiResult<Vec<PersonCard>> {
    let mut ids: Vec<String> = Vec::new();
    for id in q.ids.split(',').map(str::trim).filter(|x| valid_id(x)) {
        if !ids.iter().any(|x| x == id) {
            ids.push(id.to_string());
        }
    }
    ids.truncate(50);
    let (viewer, is_owner) = viewer(&s);
    let (found, from_cache, nexus_ok) = views_from(&s, &ids, true, viewer.clone()).await;
    Ok(Json(
        ids.iter()
            .map(|id| {
                card_for_user(
                    &s,
                    id,
                    found.get(id).and_then(|v| v.as_ref()),
                    viewer.as_deref(),
                    is_owner,
                    nexus_ok || from_cache.contains(id),
                )
            })
            .collect(),
    ))
}

/// `GET /v1/profiles/<id>`: their profile and the music they tag in public.
pub(crate) async fn page(State(s): State<Arc<NodeState>>, Path(id): Path<String>) -> ApiResult<PersonPage> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("that isn't a Pubky key"));
    }
    let (viewer, is_owner) = viewer(&s);
    let d = s.discovery();
    // One profile with the viewer's relationship (fresh: the follow button needs it); distinguish
    // NotFound from failed/timed-out Nexus so failures never cache or report `follow_known: true`.
    // The Person page always asks Nexus even inside the 30 s list cooldown (`f M3`).
    let (nexus_view, nexus_ok) = match &d {
        Some(d) => {
            match tokio::time::timeout(Duration::from_secs(5), d.nexus().user(&id, viewer.as_deref())).await {
                Ok(Ok(v)) => {
                    clear_nexus_failed(&s);
                    (Some(v), true)
                }
                Ok(Err(NexusError::NotFound)) => {
                    clear_nexus_failed(&s);
                    (None, true)
                }
                Ok(Err(_)) | Err(_) => {
                    mark_nexus_failed(&s);
                    (None, false)
                }
            }
        }
        None => (None, false),
    };
    // Not on Nexus yet: their own profile.json, straight from their homeserver
    let view = match nexus_view.as_ref() {
        Some(v) => Some(v.clone()),
        None => profile_from_homeserver(&s, &id).await,
    };
    if nexus_ok {
        if let Some(v) = &nexus_view {
            s.profile_cache
                .lock()
                .expect("profiles")
                .insert((viewer.clone(), id.clone()), (Instant::now(), Some(v.clone())));
        }
    }
    let mut pg = PersonPage {
        card: card_for_user(&s, &id, view.as_ref(), viewer.as_deref(), is_owner, nexus_ok),
        profile_url: format!("https://pubky.app/profile/{id}"),
        ..Default::default()
    };
    let is_listener = matches!(
        crate::accounts::asking(),
        crate::accounts::Who::Listener(_) | crate::accounts::Who::ListenerOnNode(_)
    );
    // When Nexus didn't answer, returned NotFound, or no contact is set, check the owner's own
    // homeserver for a follow file (v1 or legacy path) only when the owner is asking (`f N3`, `f L1`).
    if is_owner
        && (!pg.card.follow_known || nexus_view.is_none())
        && pg.card.id != viewer.as_deref().unwrap_or("")
    {
        #[cfg(test)]
        let mock_hs: Option<Option<bool>> = MOCK_FOLLOW_FILES
            .try_with(|m| {
                let guard = m.lock().expect("mock follow hs");
                guard.as_ref().map(|set| set.contains(&id))
            })
            .ok();
        #[cfg(not(test))]
        let mock_hs: Option<Option<bool>> = None;
        let hs_ans = match mock_hs {
            Some(ans) => ans,
            None => match s.sync_handle() {
                Some(sync) => follow_on_homeserver(&sync, &id).await,
                None => None,
            },
        };
        let has_session = mock_hs.is_some() || s.sync_handle().is_some();
        match hs_ans {
            Some(hs_on) => {
                pg.card.follow_known = true;
                pg.card.following = hs_on;
            }
            None if has_session => {
                pg.card.follow_known =
                    card_for_user(&s, &id, view.as_ref(), viewer.as_deref(), is_owner, false).follow_known;
            }
            None => {}
        }
    }
    if let Some(v) = &view {
        pg.bio = v.details.bio.clone().filter(|b| !b.trim().is_empty());
        pg.status = v.details.status.clone().filter(|b| !b.trim().is_empty());
        pg.links = v
            .details
            .links
            .iter()
            .filter(|l| l.url.starts_with("http"))
            .cloned()
            .collect();
        pg.followed_by = v.relationship.as_ref().is_some_and(|r| r.followed_by);
        pg.followers = v.counts.followers;
        pg.following_count = v.counts.following;
    }
    // Their music: what they tagged, through Pinakes
    match &d {
        Some(d) => {
            let q = pm_pubky::pinakes::SearchQuery {
                author: Some(id.clone()),
                collapse: Some("group".into()),
                facet: Some("tags".into()),
                sort: Some("recent".into()),
                limit: Some(40),
                ..Default::default()
            };
            match tokio::time::timeout(Duration::from_secs(5), d.pinakes().search(&q)).await {
                Ok(Ok(r)) => {
                    pg.tags = r
                        .facets
                        .as_ref()
                        .map(|f| f.tags.iter().map(|t| (t.label.clone(), t.count)).collect())
                        .unwrap_or_default();
                    pg.tagged = r.items.iter().filter_map(crate::search::card_hit).collect();
                }
                Ok(Err(e)) => {
                    pg.tagged_error = Some(crate::home::clean_pinakes_err("person tagged lookup", &e));
                }
                Err(_) => pg.tagged_error = Some("Pubky did not answer in time.".into()),
            }
        }
        None => {
            pg.tagged_error = Some(if is_listener {
                OWNER_MUST_SET_CONTACT.into()
            } else {
                "Set the upstream contact in Settings to load tags from Pubky.".into()
            });
        }
    }
    Ok(Json(pg))
}

async fn follow_on_homeserver(sync: &crate::sync::PubkySync, id: &str) -> Option<bool> {
    use pubky_social_specs::traits::HasIdPath;
    let v1_path = pubky_social_specs::PubkySocialFollow::create_path(id);
    let legacy_path = format!("/pub/pubky.app/follows/{id}");
    let hs = sync.homeserver();
    for path in [&v1_path, &legacy_path] {
        match tokio::time::timeout(
            Duration::from_secs(3),
            hs.get_bytes(
                sync.z32(),
                path,
                pm_pubky::Visibility::Public,
                Some(sync.session()),
            ),
        )
        .await
        {
            Ok(Ok(_)) => return Some(true),
            Ok(Err(e)) if e.is_not_found() => continue,
            Ok(Err(_)) | Err(_) => return None,
        }
    }
    Some(false)
}

/// Where a person's profile is, newest spec first.
const PROFILE_PATHS: [&str; 2] = ["/pub/social/v1/profile.json", "/pub/pubky.app/profile.json"];

/// A person Nexus doesn't know yet: their profile read from their homeserver, the social v1 one
/// first, then the older pubky.app one (both have `name`, `bio`, `status`, `links`).
async fn profile_from_homeserver(s: &NodeState, id: &str) -> Option<UserView> {
    #[cfg(test)]
    s.hs_profile_reads
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let h = s.homeserver().ok()?;
    let mut found = None;
    for path in PROFILE_PATHS {
        let read = tokio::time::timeout(
            Duration::from_secs(5),
            h.get_bytes(id, path, pm_pubky::Visibility::Public, None),
        )
        .await;
        if let Ok(Ok(bytes)) = read {
            found = Some(bytes);
            break;
        }
    }
    let p: serde_json::Value = serde_json::from_slice(&found?).ok()?;
    Some(UserView {
        details: pm_pubky::nexus::UserDetails {
            id: id.to_string(),
            name: p["name"].as_str().unwrap_or_default().chars().take(50).collect(),
            bio: p["bio"].as_str().map(|b| b.chars().take(500).collect()),
            status: p["status"].as_str().map(|b| b.chars().take(100).collect()),
            image: None,
            links: p["links"]
                .as_array()
                .map(|l| {
                    l.iter()
                        .take(10)
                        .filter_map(|x| {
                            Some(pm_pubky::nexus::UserLink {
                                title: x["title"].as_str()?.chars().take(50).collect(),
                                url: x["url"].as_str()?.chars().take(300).collect(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
        },
        ..Default::default()
    })
}

/// Their picture's bytes and type, kept on the node a day (browsers never ask Nexus).
async fn avatar_bytes(s: &NodeState, id: &str) -> Option<(Vec<u8>, &'static str)> {
    let dir = s.art_dir.join("people");
    let path = dir.join(id);
    let fresh = tokio::fs::metadata(&path)
        .await
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age < AVATAR_TTL);
    if !fresh {
        let d = s.discovery()?;
        match tokio::time::timeout(Duration::from_secs(5), d.nexus().avatar(id)).await {
            // Kept only when it is a picture (read with a cap, nexus.rs `avatar`)
            Ok(Ok((bytes, _))) if pm_library::image_type(&bytes).is_some() => {
                let _ = tokio::fs::create_dir_all(&dir).await;
                let _ = tokio::fs::write(&path, &bytes).await;
            }
            // Not a picture, or too large: none for a day (an empty file in its place, so it is
            // not asked for again at every request, and an older picture no longer shows)
            Ok(Ok(_)) | Ok(Err(NexusError::TooLarge(_))) => {
                let _ = tokio::fs::create_dir_all(&dir).await;
                let _ = tokio::fs::write(&path, b"").await;
                return None;
            }
            Ok(Err(NexusError::NotFound)) => return None,
            // Keep serving the old one when Nexus doesn't answer
            _ if path.is_file() => {}
            _ => return None,
        }
    }
    let bytes = tokio::fs::read(&path).await.ok()?;
    // Raster pictures only, by their bytes: an SVG or anything else is no picture here
    let mime = pm_library::image_type(&bytes)?;
    Some((bytes, mime))
}

/// `GET /v1/profiles/<id>/avatar`: their picture.
pub(crate) async fn avatar(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("that isn't a Pubky key"));
    }
    let (bytes, _) = avatar_bytes(&s, &id)
        .await
        .ok_or_else(|| ApiError::not_found("no picture"))?;
    crate::art::picture(bytes, "private, max-age=86400")
}

/// Pictures bigger than this stay off the Log in screen (it shows initials instead).
const FACE_MAX: usize = 256 * 1024;

/// A person on the Log in screen, which has no token to load `/v1/profiles` with: their name
/// and picture (a `data:` URL) in the answer itself.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct LoginFace {
    /// Raw z32 key.
    pub id: String,
    /// Their name, or a short form of the key.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
}

/// Where the Log in screen's faces come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FaceFrom {
    /// The node's owner: any source; the picture at [`OWNER_AVATAR`] (the start answer stays small).
    Owner,
    /// Someone who approved a log in, who may be anyone: the cache or Nexus only (never a
    /// homeserver they name); the picture inline.
    Nexus,
}

/// The owner's picture for the Log in screen (no token).
pub(crate) const OWNER_AVATAR: &str = "/v1/auth/pubky/owner/avatar";

/// [`LoginFace`] of `key` (with or without `pubky`), a few seconds at most.
pub(crate) async fn login_face(s: &NodeState, key: &str, from: FaceFrom) -> LoginFace {
    use base64::Engine as _;
    let id = key.trim_start_matches("pubky").to_string();
    if !valid_id(&id) {
        return LoginFace {
            name: short(&id),
            id,
            avatar: None,
        };
    }
    let found = tokio::time::timeout(Duration::from_secs(6), async {
        let v = views_from(s, std::slice::from_ref(&id), from == FaceFrom::Owner, me(s))
            .await
            .0
            .remove(&id)
            .flatten();
        let name = v
            .as_ref()
            .map(|u| u.details.name.trim().to_string())
            .filter(|n| !n.is_empty());
        let has_pic = v.as_ref().is_some_and(|u| u.details.image.is_some());
        let avatar = match from {
            _ if !has_pic => None,
            FaceFrom::Owner => Some(OWNER_AVATAR.to_string()),
            FaceFrom::Nexus => avatar_bytes(s, &id)
                .await
                .filter(|(b, _)| b.len() <= FACE_MAX)
                .map(|(b, mime)| {
                    format!(
                        "data:{mime};base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(b)
                    )
                }),
        };
        (name, avatar)
    })
    .await
    .unwrap_or_default();
    LoginFace {
        name: found.0.unwrap_or_else(|| short(&id)),
        avatar: found.1,
        id,
    }
}

/// `GET /v1/auth/pubky/owner/avatar` (no token): the node's owner's picture, for the Log in screen.
pub(crate) async fn owner_avatar(State(s): State<Arc<NodeState>>) -> Result<Response, ApiError> {
    let owner = s
        .sync_handle()
        .map(|h| crate::sync::raw_key(h.z32()).to_string())
        .ok_or_else(|| ApiError::not_found("no picture"))?;
    avatar(State(s), Path(owner)).await
}

#[derive(Debug, Serialize)]
pub struct Followed {
    pub id: String,
    pub following: bool,
}

/// `PUT` / `DELETE /v1/profiles/<id>/follow`: the social v1 follow on your homeserver, and the
/// older pubky.app one while Nexus indexes only that.
pub(crate) async fn follow(State(s): State<Arc<NodeState>>, Path(id): Path<String>) -> ApiResult<Followed> {
    set_follow(&s, &id, true).await
}

pub(crate) async fn unfollow(State(s): State<Arc<NodeState>>, Path(id): Path<String>) -> ApiResult<Followed> {
    set_follow(&s, &id, false).await
}

async fn set_follow(s: &NodeState, id: &str, on: bool) -> ApiResult<Followed> {
    if !valid_id(id) {
        return Err(ApiError::bad_request("that isn't a Pubky key"));
    }
    #[cfg(test)]
    if let Ok(mock) = MOCK_FOLLOW_FILES.try_with(|m| m.clone()) {
        let owner = me(s).ok_or_else(|| {
            ApiError::new(
                StatusCode::PRECONDITION_FAILED,
                "Sign in with Pubky first (Settings › Accounts)",
            )
        })?;
        let owner_key = crate::sync::raw_key(&owner);
        if owner_key == id {
            return Err(ApiError::bad_request("that's you"));
        }
        {
            let mut guard = mock.lock().expect("mock follow hs");
            let set = guard.get_or_insert_with(std::collections::HashSet::new);
            if on {
                set.insert(id.to_string());
            } else {
                set.remove(id);
            }
        }
        s.library.lock().expect("library poisoned").set_setting(
            &format!("{FOLLOW_KEY}{owner_key}.{id}"),
            &format!("{}:{}", if on { 1 } else { 0 }, pm_library::db::now_unix()),
        )?;
        s.profile_cache
            .lock()
            .expect("profiles")
            .remove(&(Some(owner_key.to_string()), id.to_string()));
        crate::home::invalidate_caller(s, None, &["following", "new-collections", "similar-people"]);
        return Ok(Json(Followed {
            id: id.to_string(),
            following: on,
        }));
    }
    let sync = s.sync_handle().ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Sign in with Pubky first (Settings › Account)",
        )
    })?;
    if sync.z32() == id {
        return Err(ApiError::bad_request("that's you"));
    }
    let hs = sync.homeserver();
    let both_ok = hs.write_follow(sync.session(), id, on).await.map_err(|e| {
        ApiError::new(
            StatusCode::BAD_GATEWAY,
            format!("Your homeserver didn't take it: {e}"),
        )
    })?;
    if !on && !both_ok {
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "Your homeserver didn't take the public unfollow; sign in again with updated permissions",
        ));
    }
    let owner_key = crate::sync::raw_key(sync.z32());
    {
        let lib = s.library.lock().expect("library poisoned");
        lib.set_setting(
            &format!("{FOLLOW_KEY}{owner_key}.{id}"),
            &format!("{}:{}", if on { 1 } else { 0 }, pm_library::db::now_unix()),
        )?;
        // Prune expired or legacy pre-viewer follow notes (`f L-h`).
        if let Ok(entries) = lib.settings_with_prefix(FOLLOW_KEY) {
            for (k, val) in entries {
                let tail = k.strip_prefix(FOLLOW_KEY).unwrap_or("");
                if !tail.contains('.') || parse_follow_val(&val).is_none() {
                    let _ = lib.delete_setting(&k);
                }
            }
        }
    }
    s.profile_cache
        .lock()
        .expect("profiles")
        .remove(&(Some(owner_key.to_string()), id.to_string()));
    crate::home::invalidate_caller(s, None, &["following", "new-collections", "similar-people"]);
    Ok(Json(Followed {
        id: id.to_string(),
        following: on,
    }))
}

#[cfg(test)]
tokio::task_local! {
    static MOCK_FOLLOW_FILES: std::sync::Arc<std::sync::Mutex<Option<std::collections::HashSet<String>>>>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{as_owner, Who, ASKING};

    /// The handlers as the owner asks them; `super::list` and `super::page` under [`ASKING`] for
    /// anyone else.
    async fn list(s: State<Arc<NodeState>>, q: Query<PeopleQuery>) -> ApiResult<Vec<PersonCard>> {
        as_owner(super::list(s, q)).await
    }

    async fn page(s: State<Arc<NodeState>>, id: Path<String>) -> ApiResult<PersonPage> {
        as_owner(super::page(s, id)).await
    }

    /// People and a person's page answer with the relationship of whoever asks: the owner's, each
    /// listener's own, or none without an account, and never one another person's answer left behind.
    #[tokio::test]
    async fn people_answer_with_the_relationship_of_whoever_asks() {
        use axum::extract::RawQuery;
        use axum::routing::{get, post};
        use std::sync::atomic::{AtomicBool, Ordering};

        const ADA: &str = "dgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const NEW: &str = "egjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const OWNER: &str = "ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANNA: &str = "tbepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
        const BEN: &str = "o4dksfbqk85ogzdb5osziw6befigbuxmuxkuxq8434q89uj56uyy";

        // Nexus: the owner and Ada follow each other, Ben follows her, Anna does once `anna` is set.
        // It doesn't know NEW, whose follow file the owner has on their homeserver
        let anna = Arc::new(AtomicBool::new(false));
        let person = {
            let anna = anna.clone();
            move |id: &str, viewer: Option<&str>| {
                let mut v = serde_json::json!({"details": {"id": id, "name": "Ada", "links": []}});
                let following = match viewer {
                    Some(OWNER | BEN) => true,
                    Some(ANNA) => anna.load(Ordering::SeqCst),
                    _ => return v,
                };
                v["relationship"] =
                    serde_json::json!({"following": following, "followed_by": viewer == Some(OWNER)});
                v
            }
        };
        let one = person.clone();
        let mock = axum::Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(move |Json(b): Json<serde_json::Value>| {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                    let all: Vec<_> = ids
                        .iter()
                        .filter(|id| *id != NEW)
                        .map(|id| person(id, b["viewer_id"].as_str()))
                        .collect();
                    async move { Json(all) }
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get(move |Path(id): Path<String>, RawQuery(q): RawQuery| {
                    let answer = (id != NEW)
                        .then(|| one(&id, q.as_deref().and_then(|q| q.strip_prefix("viewer_id="))))
                        .map(Json)
                        .ok_or(StatusCode::NOT_FOUND);
                    async move { answer }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-tok"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some(OWNER));

        // (Ada's `following`, whose cards say `you`) in the people menu
        let menu = |who: Who| {
            let ids = [ADA, OWNER, ANNA, BEN].join(",");
            let asked = super::list(State(s.clone()), Query(PeopleQuery { ids }));
            async move {
                let Json(cards) = ASKING.scope(who, asked).await.unwrap();
                assert!(cards.iter().all(|c| c.follow_known), "{cards:?}");
                let you: Vec<String> = cards.iter().filter(|c| c.you).map(|c| c.id.clone()).collect();
                (cards[0].following, you.join(","))
            }
        };
        // (`following`, `followed_by`, `you`) on a person's page
        let person_page = |who: Who, id: &str| {
            let asked = super::page(State(s.clone()), Path(id.to_string()));
            async move {
                let Json(pg) = ASKING.scope(who, asked).await.unwrap();
                (pg.card.following, pg.followed_by, pg.card.you)
            }
        };
        let (ann, ben) = (Who::Listener(ANNA.into()), Who::ListenerOnNode(BEN.into()));

        // The owner first, so that their answer is the one kept
        assert_eq!(menu(Who::Owner).await, (true, OWNER.to_string()));
        assert_eq!(menu(ann.clone()).await, (false, ANNA.to_string()), "Anna's own");
        assert_eq!(menu(ben.clone()).await, (true, BEN.to_string()), "Ben's own");
        assert_eq!(menu(Who::Nobody).await, (false, String::new()), "no account");
        assert_eq!(person_page(Who::Owner, ADA).await, (true, true, false));
        assert_eq!(person_page(ann.clone(), ADA).await, (false, false, false));
        assert_eq!(person_page(ben.clone(), ADA).await, (true, false, false));
        assert_eq!(person_page(Who::Nobody, ADA).await, (false, false, false));
        assert!(person_page(ann.clone(), ANNA).await.2, "Anna's own page");
        assert!(
            !person_page(ann.clone(), OWNER).await.2,
            "the owner's page is not hers"
        );

        // The owner's follow file answers only the owner
        let files = Arc::new(Mutex::new(Some([NEW.to_string()].into())));
        MOCK_FOLLOW_FILES
            .scope(files, async {
                assert!(person_page(Who::Owner, NEW).await.0);
                assert!(!person_page(ann.clone(), NEW).await.0);
                assert!(!person_page(Who::Nobody, NEW).await.0);
            })
            .await;

        // Anna follows Ada in another app: the page says so at once, and the people menu after it
        anna.store(true, Ordering::SeqCst);
        assert!(person_page(ann.clone(), ADA).await.0);
        assert!(menu(ann.clone()).await.0);
        // and unfollows her: the menu alone notices within minutes, not after the owner's hour
        anna.store(false, Ordering::SeqCst);
        for (at, _) in s.profile_cache.lock().unwrap().values_mut() {
            *at = at.checked_sub(OTHERS_TTL).unwrap();
        }
        assert!(!menu(ann).await.0);
    }

    #[test]
    fn keys_are_checked_and_shortened() {
        let k = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        assert!(valid_id(k));
        assert!(!valid_id(
            "pubkygujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"
        ));
        assert!(!valid_id("../etc"));
        assert_eq!(short(k), "gujx…xexo");
    }

    #[tokio::test]
    async fn page_reports_tagged_error_when_pinakes_fails() {
        use axum::routing::get;
        const K: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = axum::Router::new()
            .route(
                "/nexus/v0/user/{id}",
                get(|| async {
                    Json(serde_json::json!({
                        "details": {"id": K, "name": "Ada", "links": []},
                        "counts": {"followers": 1, "following": 2}
                    }))
                }),
            )
            .route(
                "/v1/search",
                get(|| async { (StatusCode::BAD_GATEWAY, "pinakes down") }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        s.set_contact("test@example.org").unwrap();
        let Json(pg) = page(State(s), Path(K.into())).await.unwrap();
        assert_eq!(pg.card.name, "Ada");
        assert!(pg.card.follow_known);
        assert!(pg.tagged.is_empty());
        assert!(pg.tagged_error.is_some(), "{pg:?}");
        // Status 502 must never be reported as "Pubky is busy (429)" even if MBID has 429 (`f L-e`)
        assert!(
            !pg.tagged_error.as_deref().unwrap_or("").contains("429"),
            "{pg:?}"
        );
        // HTTP 429 IS reported via typed RateLimited variant (`g N5`)
        let rate_err = pm_pubky::pinakes::PinakesError::RateLimited { retry_after: None };
        assert!(crate::home::clean_pinakes_err("rate", &rate_err).contains("429"));

        // Without upstream contact set, tagged_error is reported cleanly (`g N7`),
        // listener sees owner-must-set wording, follow_known is false (never cached), and list answers fast (`f N4`).
        let dir2 = tempfile::tempdir().unwrap();
        let s2 =
            crate::tests::state_with(dir2.path(), None, pm_pubky::config::PmPubkyConfig::default()).await;
        let Json(pg2) = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, async {
                page(State(s2.clone()), Path(K.into())).await
            })
            .await
            .unwrap();
        assert!(
            pg2.tagged_error
                .as_deref()
                .is_some_and(|e| e.contains("Settings")),
            "{pg2:?}"
        );
        assert!(!pg2.card.follow_known, "{pg2:?}");
        assert!(s2.profile_cache.lock().unwrap().is_empty());

        let Json(pg2_l) = crate::accounts::ASKING
            .scope(
                crate::accounts::Who::Listener("rgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo".into()),
                async { super::page(State(s2.clone()), Path(K.into())).await },
            )
            .await
            .unwrap();
        assert!(
            pg2_l
                .tagged_error
                .as_deref()
                .is_some_and(|e| e.contains("node’s owner")),
            "listener gets owner-contact message: {pg2_l:?}"
        );
        let hs_before = s2.hs_profile_reads.load(std::sync::atomic::Ordering::SeqCst);
        let Json(fast_list) = list(State(s2.clone()), Query(PeopleQuery { ids: K.into() }))
            .await
            .unwrap();
        assert_eq!(fast_list.len(), 1);
        assert!(!fast_list[0].follow_known);
        assert_eq!(
            s2.hs_profile_reads.load(std::sync::atomic::Ordering::SeqCst),
            hs_before,
            "without upstream contact, list does 0 homeserver profile reads (`f N4`)"
        );
    }

    #[tokio::test]
    async fn nexus_hang_skips_lists_for_30s_but_person_page_asks_and_clears() {
        use axum::routing::{get, post};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        const K: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const K2: &str = "ogjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let hang_by_ids = Arc::new(AtomicBool::new(true));
        let by_ids_hits = Arc::new(AtomicUsize::new(0));
        let user_hits = Arc::new(AtomicUsize::new(0));
        let h1 = hang_by_ids.clone();
        let c1 = by_ids_hits.clone();
        let c2 = user_hits.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = axum::Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(move |Json(b): Json<serde_json::Value>| {
                    let hang = h1.clone();
                    let hits = c1.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        if hang.load(Ordering::SeqCst) {
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                        let ids: Vec<String> =
                            serde_json::from_value(b["user_ids"].clone()).unwrap_or_default();
                        let list: Vec<_> = ids
                            .into_iter()
                            .map(|id| {
                                serde_json::json!({
                                    "details": {"id": id, "name": "Ada", "links": []},
                                    "relationship": {"following": true, "followed_by": false}
                                })
                            })
                            .collect();
                        Json(list)
                    }
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get(move || {
                    let hits = c2.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        Json(serde_json::json!({
                            "details": {"id": K, "name": "Ada", "links": []},
                            "relationship": {"following": true, "followed_by": false},
                            "counts": {"followers": 1, "following": 2}
                        }))
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some("ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"));

        // Three list calls (+ presence known_cards + Ring login_face) while Nexus hangs: hits Nexus ONCE (`f M3`)
        let Json(l1) = list(State(s.clone()), Query(PeopleQuery { ids: K.into() }))
            .await
            .unwrap();
        assert!(!l1[0].follow_known);
        let Json(l2) = list(State(s.clone()), Query(PeopleQuery { ids: K.into() }))
            .await
            .unwrap();
        assert!(!l2[0].follow_known);
        let Json(l3) = list(State(s.clone()), Query(PeopleQuery { ids: K.into() }))
            .await
            .unwrap();
        assert!(!l3[0].follow_known);
        let _ = known_cards(&s, &[K2.into()]).await;
        let _ = login_face(&s, K2, FaceFrom::Nexus).await;
        assert_eq!(
            by_ids_hits.load(Ordering::SeqCst),
            1,
            "list, presence, and Ring login while Nexus hangs make only 1 Nexus request"
        );

        // Person page asks anyway and its answer clears the mark
        let Json(pg) = page(State(s.clone()), Path(K.into())).await.unwrap();
        assert_eq!(
            user_hits.load(Ordering::SeqCst),
            1,
            "person page still asks Nexus"
        );
        assert!(pg.card.follow_known && pg.card.following);
        assert!(
            s.nexus_failed_at.lock().unwrap().is_none(),
            "person page answer clears nexus_failed_at"
        );

        // Changing contact also clears nexus_failed_at so a new key asks Nexus again
        hang_by_ids.store(false, Ordering::SeqCst);
        *s.nexus_failed_at.lock().unwrap() = Some(Instant::now());
        s.set_contact("new@example.org").unwrap();
        let Json(l4) = list(State(s.clone()), Query(PeopleQuery { ids: K2.into() }))
            .await
            .unwrap();
        assert!(l4[0].follow_known && l4[0].following);
        assert_eq!(by_ids_hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn nexus_failure_marks_follow_unknown_and_does_not_poison_cache() {
        use axum::routing::{get, post};
        const K: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const K2: &str = "ogjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let down = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let d1 = down.clone();
        let d2 = down.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = axum::Router::new()
            .route(
                "/nexus/v0/user/{id}",
                get(move || {
                    let down = d1.clone();
                    async move {
                        if down.load(std::sync::atomic::Ordering::SeqCst) {
                            return Err((StatusCode::BAD_GATEWAY, "down"));
                        }
                        Ok(Json(serde_json::json!({
                            "details": {"id": K, "name": "Ada", "links": []},
                            "relationship": {"following": true, "followed_by": false},
                            "counts": {"followers": 1, "following": 2}
                        })))
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(move |Json(b): Json<serde_json::Value>| {
                    let down = d2.clone();
                    async move {
                        if down.load(std::sync::atomic::Ordering::SeqCst) {
                            return Err((StatusCode::BAD_GATEWAY, "down"));
                        }
                        let ids: Vec<String> =
                            serde_json::from_value(b["user_ids"].clone()).unwrap_or_default();
                        let list: Vec<_> = ids
                            .into_iter()
                            .map(|id| {
                                serde_json::json!({
                                    "details": {"id": id, "name": "Ada", "links": []},
                                    "relationship": {"following": true, "followed_by": false}
                                })
                            })
                            .collect();
                        Ok(Json(list))
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some("ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"));

        let Json(cards_down) = list(State(s.clone()), Query(PeopleQuery { ids: K.into() }))
            .await
            .unwrap();
        assert!(!cards_down[0].follow_known, "{cards_down:?}");
        assert!(s.profile_cache.lock().unwrap().is_empty());
        let Json(pg_down) = page(State(s.clone()), Path(K.into())).await.unwrap();
        assert!(!pg_down.card.follow_known, "{pg_down:?}");
        assert!(s.profile_cache.lock().unwrap().is_empty());

        down.store(false, std::sync::atomic::Ordering::SeqCst);
        // Person page always asks Nexus even within 30s and clears the failure mark
        let Json(pg_ok) = page(State(s.clone()), Path(K.into())).await.unwrap();
        assert!(pg_ok.card.follow_known && pg_ok.card.following, "{pg_ok:?}");
        let Json(cards_ok) = list(State(s.clone()), Query(PeopleQuery { ids: K2.into() }))
            .await
            .unwrap();
        assert!(cards_ok[0].follow_known && cards_ok[0].following, "{cards_ok:?}");
    }

    #[tokio::test]
    async fn a_person_nexus_does_not_know_is_still_followed() {
        use axum::{http::StatusCode, routing::get, Json, Router};
        use std::collections::HashSet;

        const K: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const OWNER: &str = "ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/nexus/v0/user/{id}",
                get(|| async {
                    (
                        StatusCode::NOT_FOUND,
                        Json(serde_json::json!({"error": "User not found"})),
                    )
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                axum::routing::post(|| async { Json(Vec::<serde_json::Value>::new()) }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-tok"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some(OWNER));

        let mock_hs = Arc::new(std::sync::Mutex::new(Some(HashSet::from([K.to_string()]))));
        MOCK_FOLLOW_FILES
            .scope(mock_hs.clone(), async {
                // Nexus answers 404, no local FOLLOW_KEY note, follow file is on owner's homeserver -> following true
                let Json(pg_followed) = page(State(s.clone()), Path(K.into())).await.unwrap();
                assert!(pg_followed.card.follow_known, "{pg_followed:?}");
                assert!(
                    pg_followed.card.following,
                    "Nexus 404 must still read owner's homeserver follow file: {pg_followed:?}"
                );

                // Unfollow removes the follow file -> following false
                let Json(unf) = unfollow(State(s.clone()), Path(K.into())).await.unwrap();
                assert!(!unf.following, "{unf:?}");
                s.library
                    .lock()
                    .unwrap()
                    .delete_setting(&format!("{FOLLOW_KEY}{OWNER}.{K}"))
                    .unwrap();
                let Json(pg_unfollowed) = page(State(s.clone()), Path(K.into())).await.unwrap();
                assert!(pg_unfollowed.card.follow_known, "{pg_unfollowed:?}");
                assert!(
                    !pg_unfollowed.card.following,
                    "after Unfollow, homeserver check reports following=false: {pg_unfollowed:?}"
                );
            })
            .await;
    }

    #[tokio::test]
    async fn a_person_nexus_does_not_know_and_no_homeserver_answer_is_not_known() {
        use axum::{http::StatusCode, routing::get, Json, Router};

        const K: &str = "cgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const OWNER: &str = "ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/nexus/v0/user/{id}",
                get(|| async {
                    (
                        StatusCode::NOT_FOUND,
                        Json(serde_json::json!({"error": "User not found"})),
                    )
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                axum::routing::post(|| async { Json(Vec::<serde_json::Value>::new()) }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-tok"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some(OWNER));

        let no_hs = Arc::new(std::sync::Mutex::new(None));
        MOCK_FOLLOW_FILES
            .scope(no_hs, async {
                let Json(pg) = page(State(s.clone()), Path(K.into())).await.unwrap();
                assert!(
                    !pg.card.follow_known,
                    "Nexus 404 + no homeserver answer must report follow_known=false: {pg:?}"
                );
                assert!(!pg.card.following, "{pg:?}");
            })
            .await;
    }
}
