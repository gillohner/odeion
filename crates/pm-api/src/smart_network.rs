//! Smart playlists with tags from the network (TASK-pinakes-social-ux.md E2): "Tags from" (`reach`:
//! `following`, `friends` or `all`) with `tags` and `match` finds music people in that reach
//! tagged, through Pinakes' generic search (`/v1/search?tags=…&reach=…&viewer=…`), and who tagged
//! it through Nexus' resource views by URI. Each item says where it would play from here (the
//! library, a connected service), else it is a card. `reach: me` (the default) is the library
//! alone, as before.
//!
//! Saving such a smart playlist also writes it as a music feed (`pubky-music-specs` `MusicFeed`,
//! `/priv/music/v1/feeds/{id}.json`) to the owner's homeserver, so other clients can read it.

use crate::smart::{Rules, SmartPlaylist};
use crate::state::NodeState;
use crate::types::PlaysFrom;
use crate::ApiError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long one network answer is reused (the editor previews on every change).
const CACHE: Duration = Duration::from_secs(300);
/// Most taggers named per item.
const TAGGERS_SHOWN: usize = 5;

/// Someone who tagged a network item.
pub use pm_pubky::discovery::Tagger;

/// One item from the network.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct NetworkItem {
    pub uri: String,
    /// `track`, `album`, `artist` or `playlist`.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// The service the card is from (`tidal.com`, `open.spotify.com`, …).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    /// The card's own page (a service URL).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// Where Play takes it from here; none: show it as a card.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plays_from: Option<PlaysFrom>,
    /// Up to five, with their labels.
    pub tagged_by: Vec<Tagger>,
    /// Everyone who tagged it with one of the labels.
    pub taggers_count: usize,
    #[serde(skip)]
    pub also_on: Vec<pm_sources::types::Version>,
    #[serde(skip)]
    pub(crate) in_library: Option<pm_model::Track>,
    #[serde(skip)]
    pub(crate) taggers_hint: Option<u32>,
}

fn re_resolve_network_items(s: &NodeState, items: &mut [NetworkItem]) {
    let acc = crate::discover::service_access(s);
    for it in items.iter_mut() {
        let di = crate::types::DiscoverItem {
            kind: it.kind.clone(),
            taggers: it.taggers_hint,
            in_library: it.in_library.clone(),
            also_on: it.also_on.clone(),
            page: it.page.clone(),
            ..Default::default()
        };
        it.plays_from = crate::discover::resolve(&acc, &di, None).plays_from;
    }
    items.sort_by_key(|it| it.plays_from.is_none());
}

/// The smart playlist's music feed on the homeserver.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FeedRef {
    pub id: String,
    /// `pubky://<owner>/priv/music/v1/feeds/<id>.json`, or the `/pub/` copy once published.
    pub uri: String,
    pub public: bool,
}

/// Checks `reach`, `tags`, `match` and `network_limit`.
pub(crate) fn check(r: &Rules) -> Result<(), ApiError> {
    pm_pubky::smart_rules::check_rules(r).map_err(ApiError::bad_request)
}

type CacheKey = (String, Vec<String>, String, String, Option<String>);
type Cache = Mutex<HashMap<CacheKey, (Instant, Vec<NetworkItem>, Option<String>)>>;

/// Answers older than this are dropped when a new one is kept.
const CACHE_KEEP: Duration = Duration::from_secs(24 * 3600);

fn cache() -> &'static Cache {
    static C: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();
    C.get_or_init(Default::default)
}

/// Network matches plus an optional truncation note.
#[derive(Debug, Default)]
pub(crate) struct NetworkAnswer {
    pub items: Vec<NetworkItem>,
    pub note: Option<String>,
}

/// Make every cached answer `by` older (tests: an answer past its time).
#[cfg(test)]
pub(crate) fn age_answers(by: Duration) {
    for (at, _, _) in cache().lock().expect("network cache").values_mut() {
        *at = at.checked_sub(by).unwrap_or(*at);
    }
}

fn raw_key(z32: &str) -> &str {
    z32.strip_prefix("pubky").filter(|k| k.len() == 52).unwrap_or(z32)
}

/// Who tagged an item, each with the labels they used.
type TaggedBy = Vec<(String, Vec<String>)>;

/// Why the network gave no answer now, in plain words, and what it answered last time (empty
/// when it never did).
#[derive(Debug, Default)]
pub(crate) struct NoAnswer {
    pub note: String,
    pub last_known: Vec<NetworkItem>,
}

impl From<String> for NoAnswer {
    fn from(note: String) -> Self {
        NoAnswer {
            note,
            last_known: Vec::new(),
        }
    }
}

impl From<&str> for NoAnswer {
    fn from(note: &str) -> Self {
        note.to_string().into()
    }
}

/// The music people in the rules' reach tagged with the rules' tags; `Err` says in plain words
/// why there is none now (no Pubky sign-in for a personal reach, Pinakes unreachable), with the
/// last answer when Pinakes didn't answer.
pub(crate) async fn network(s: &Arc<NodeState>, r: &Rules) -> Result<NetworkAnswer, NoAnswer> {
    if r.reach == "me" || r.reach == "suggested" || r.tags.is_empty() {
        return Ok(NetworkAnswer::default());
    }
    let tags = pubky_music_specs::feed_tags(&r.tags)?.unwrap_or_default();
    let caller_viewer = match crate::accounts::asking() {
        crate::accounts::Who::Listener(k) | crate::accounts::Who::ListenerOnNode(k) => {
            Some(raw_key(&k).to_string())
        }
        crate::accounts::Who::Owner | crate::accounts::Who::Nobody => s
            .sync_handle()
            .map(|h| raw_key(h.z32()).to_string())
            .or_else(|| s.test_owner_z32().map(|k| raw_key(&k).to_string())),
    };
    let viewer = match r.reach.as_str() {
        "all" => None,
        "wot" => Some(caller_viewer.ok_or("Sign in with Pubky to use tags from your network")?),
        _ => Some(caller_viewer.ok_or("Sign in with Pubky to use tags from people you follow")?),
    };
    let d = s
        .discovery()
        .ok_or("Pinakes isn't set up on this node (Settings › This node)")?;
    let limit = r.network_limit.unwrap_or(100);
    let key: CacheKey = (
        d.pinakes().base().to_string(),
        tags.clone(),
        r.tags_match.clone(),
        r.reach.clone(),
        viewer.clone(),
    );
    if let Some((at, mut items, trunc)) = cache().lock().expect("network cache").get(&key).cloned() {
        if at.elapsed() < CACHE {
            re_resolve_network_items(s, &mut items);
            let sliced: Vec<NetworkItem> = items.iter().take(limit).cloned().collect();
            let note = if items.len() > limit || trunc.is_some() {
                trunc.or_else(|| {
                    Some(format!(
                        "Showing the first {} network songs of {}",
                        sliced.len(),
                        items.len()
                    ))
                })
            } else {
                None
            };
            return Ok(NetworkAnswer { items: sliced, note });
        }
    }
    if r.reach == "wot" && pm_pubky::pinakes::is_wot_reach_refused(d.pinakes().base()) {
        let last_known = cache()
            .lock()
            .expect("network cache")
            .get(&key)
            .map(|(_, items, _)| items.iter().take(limit).cloned().collect())
            .unwrap_or_default();
        return Err(NoAnswer {
            note: "This Pinakes server doesn’t support My network yet.".into(),
            last_known,
        });
    }
    let pinakes_reach = match r.reach.as_str() {
        "all" => None,
        "wot" => Some("wot_2".to_string()),
        other => Some(other.to_string()),
    };
    let query = pm_pubky::pinakes::SearchQuery {
        tags: Some(tags.join(",")),
        match_: (r.tags_match == "all").then(|| "all".to_string()),
        reach: pinakes_reach,
        viewer: viewer.clone(),
        limit: Some(100),
        ..Default::default()
    };
    let found = match d.pinakes().search(&query).await {
        Ok(f) => f,
        Err(e) => {
            if r.reach == "wot" && pm_pubky::pinakes::wot_reach_refused(&e) {
                pm_pubky::pinakes::remember_wot_reach_refused(d.pinakes().base());
                let last_known = cache()
                    .lock()
                    .expect("network cache")
                    .get(&key)
                    .map(|(_, items, _)| items.iter().take(limit).cloned().collect())
                    .unwrap_or_default();
                return Err(NoAnswer {
                    note: "This Pinakes server doesn’t support My network yet.".into(),
                    last_known,
                });
            }
            // What it said last time (however old) beats nothing: the playlist doesn't empty
            let last = cache().lock().expect("network cache").get(&key).cloned();
            return Err(match last {
                Some((at, items, _)) => NoAnswer {
                    note: format!(
                        "Pinakes didn't answer ({e}): this is what it found {} minutes ago",
                        at.elapsed().as_secs() / 60
                    ),
                    last_known: items.into_iter().take(limit).collect(),
                },
                None => format!("Pinakes didn't answer: {e}").into(),
            });
        }
    };
    let has_more = found.cursor.is_some() || found.reach_truncated;
    let raw_count = found.items.len();
    let cards: Vec<_> = found.items.into_iter().filter(|c| c.is_music()).collect();
    let items = crate::discover::items_for(s, cards);
    // Who tagged each, with which of the labels (Nexus, by URI)
    // At most 8 at a time, each cut short: a slow Nexus never holds the preview long
    let nexus: pm_pubky::nexus::NexusClient = d.nexus().clone();
    let uris: Vec<String> = items.iter().take(100).map(|it| it.uri.clone()).collect();
    let views: Vec<Option<pm_pubky::nexus::ResourceView>> = {
        use futures_util::StreamExt;
        let lookups = uris.into_iter().map(|uri: String| {
            let nexus = nexus.clone();
            async move {
                tokio::time::timeout(
                    std::time::Duration::from_millis(1500),
                    nexus.resource_by_uri(&uri),
                )
                .await
                .ok()
                .and_then(Result::ok)
            }
        });
        futures_util::stream::iter(lookups).buffered(8).collect().await
    };
    // Who tagged what, per item: (tagger, labels), and the most taggers any one label has
    let mut found: Vec<(TaggedBy, u64)> = Vec::new();
    for view in &views {
        let mut by: TaggedBy = Vec::new();
        let mut most = 0;
        if let Some(v) = view {
            for label in &tags {
                if let Some(t) = v.tags.iter().find(|t| &t.label == label) {
                    most = most.max(t.taggers_count.max(t.taggers.len() as u64));
                    for who in &t.taggers {
                        match by.iter_mut().find(|(k, _)| k == who) {
                            Some((_, ls)) => ls.push(label.clone()),
                            None => by.push((who.clone(), vec![label.clone()])),
                        }
                    }
                }
            }
        }
        found.push((by, most));
    }
    // Only people in the reach are named: Nexus's tagger lists are everyone's
    let reach_ids: Vec<String> = found
        .iter()
        .flat_map(|(by, _)| by.iter().map(|(k, _)| k.clone()))
        .collect();
    let in_reach: Option<HashSet<String>> =
        pm_pubky::discovery::in_reach_authors(&nexus, &reach_ids, &r.reach, viewer.as_deref()).await;
    let mut out: Vec<NetworkItem> = Vec::new();
    let mut everyone: Vec<String> = Vec::new();
    let mut found = found.into_iter();
    for it in items.into_iter() {
        let (mut by, most) = found.next().unwrap_or_default();
        // In a reach: the people in it who tagged it; everyone: the label's own count (Nexus
        // lists only some of the taggers)
        let taggers_count = match &in_reach {
            Some(keep) => {
                by.retain(|(k, _)| keep.contains(k));
                by.len()
            }
            None => (most as usize).max(by.len()),
        };
        let shown: Vec<Tagger> = by
            .into_iter()
            .take(TAGGERS_SHOWN)
            .map(|(key, labels)| Tagger {
                key,
                name: None,
                labels,
            })
            .collect();
        everyone.extend(shown.iter().map(|t| t.key.clone()));
        out.push(NetworkItem {
            uri: it.uri,
            kind: it.kind,
            title: it.title,
            artist: it.artist,
            image: it.image,
            site: it.site,
            page: it.page,
            plays_from: it.plays_from,
            tagged_by: shown,
            taggers_count,
            also_on: it.also_on,
            in_library: it.in_library,
            taggers_hint: it.taggers,
        });
    }
    // Names, in one call
    if !everyone.is_empty() {
        let names = pm_pubky::discovery::resolve_tagger_names(&nexus, &everyone, viewer.as_deref()).await;
        for it in &mut out {
            for t in &mut it.tagged_by {
                t.name = names.get(&t.key).cloned();
            }
        }
    }
    // Playable here first, then the rest (cards)
    out.sort_by_key(|it| it.plays_from.is_none());
    let empty_wot_note = if r.reach == "wot" && out.is_empty() && !has_more {
        if let Some(me) = viewer.as_deref() {
            match pm_pubky::discovery::empty_wot_note(
                &nexus,
                me,
                crate::profiles::has_fresh_local_follow(s, me),
                std::time::Duration::from_millis(if cfg!(test) { 500 } else { 3000 }),
            )
            .await
            {
                Ok(note) => Some(note),
                Err(err_note) => {
                    return Err(NoAnswer {
                        note: err_note,
                        last_known: Vec::new(),
                    });
                }
            }
        } else {
            None
        }
    } else {
        None
    };
    let truncated = has_more
        .then(|| format!("Showing the first {raw_count} network songs"))
        .or(empty_wot_note);
    {
        let mut kept = cache().lock().expect("network cache");
        kept.retain(|_, (at, _, _)| at.elapsed() < CACHE_KEEP);
    }
    cache()
        .lock()
        .expect("network cache")
        .insert(key, (Instant::now(), out.clone(), truncated.clone()));
    let sliced: Vec<NetworkItem> = out.iter().take(limit).cloned().collect();
    let note = if out.len() > limit {
        Some(format!(
            "Showing the first {} network songs of {}",
            sliced.len(),
            out.len()
        ))
    } else {
        truncated
    };
    Ok(NetworkAnswer { items: sliced, note })
}

/// The smart playlist as a music feed: its rules in the spec's terms (library ids become the
/// songs' canonical URIs; what has none is left out of the feed, not of the playlist).
pub(crate) fn as_feed(
    s: &NodeState,
    p: &SmartPlaylist,
    created_at: i64,
) -> Result<pubky_music_specs::MusicFeed, String> {
    use pubky_music_specs::{
        MusicFeedConfig, MusicFeedContent, MusicFeedLeaveOut, MusicFeedLimit, MusicFeedMatch, MusicFeedRule,
        MusicFeedSort, PubkySocialFeedLayout, PubkySocialFeedReach,
    };
    let r = &p.rules;
    let lib = s.library.lock().expect("library poisoned");
    let track_uri = |id: i64| {
        lib.get_track(pm_model::TrackId(id))
            .ok()
            .flatten()
            .and_then(|t| t.publishable_uri().map(|u| u.to_url()))
    };
    let seeds = r
        .seeds
        .iter()
        .filter_map(|sd| match sd.kind.as_str() {
            "track" => track_uri(sd.id),
            "album" => lib
                .get_album(sd.id)
                .ok()
                .flatten()
                .and_then(|a| a.release_mbid)
                .map(|m| pm_model::MusicUri::Release { mbid: m }.to_url()),
            "artist" => lib
                .get_artist(sd.id)
                .ok()
                .flatten()
                .and_then(|a| a.mbid)
                .map(|m| pm_model::MusicUri::Artist { mbid: m }.to_url()),
            _ => None,
        })
        .collect();
    let leave_out = (!r.exclude.artists.is_empty()
        || !r.exclude.genres.is_empty()
        || !r.exclude.tracks.is_empty()
        || r.exclude.played_within_days.is_some())
    .then(|| MusicFeedLeaveOut {
        artists: r.exclude.artists.clone(),
        genres: r.exclude.genres.clone(),
        uris: r.exclude.tracks.iter().filter_map(|id| track_uri(*id)).collect(),
        played_within_days: r.exclude.played_within_days,
        extra: Default::default(),
    });
    drop(lib);
    let rules: Vec<MusicFeedRule> = r.rules.iter().map(feed_rule).collect();
    // Any of several rules: said so, or a reader would apply them all
    let rules_match = (r.matches == "any" && rules.len() > 1).then_some(MusicFeedMatch::Any);
    let config = MusicFeedConfig {
        tags: Some(r.tags.clone()).filter(|t| !t.is_empty()),
        tags_match: if r.tags_match == "all" {
            MusicFeedMatch::All
        } else {
            MusicFeedMatch::Any
        },
        reach: PubkySocialFeedReach::from(r.reach.clone()),
        sort: match r.sort.as_str() {
            "newest" => MusicFeedSort::Recent,
            "most_played" => MusicFeedSort::Popularity,
            _ => MusicFeedSort::Random,
        },
        content: MusicFeedContent::Songs,
        layout: PubkySocialFeedLayout::List,
        rules,
        rules_match,
        leave_out,
        limit: Some(MusicFeedLimit {
            songs: Some(r.limit.clamp(1, 1000) as u32),
            minutes: r.minutes.map(|m| m.clamp(1, 1440)),
        }),
        seeds,
        extra: Default::default(),
    };
    let feed = pubky_music_specs::MusicFeed::new(config, &p.name, Some("list-music"), created_at)?;
    Ok(feed)
}

/// A rule as the feed says it, with the op the node applies: the node takes a rule without one
/// (or a range with no upper end), the spec doesn't, and a save must not fail on it.
fn feed_rule(x: &crate::smart::Rule) -> pubky_music_specs::MusicFeedRule {
    let field = match x.field.as_str() {
        "bookmark" | "favourite" => "bookmarked".to_string(),
        f => f.to_string(),
    };
    let to = x.to.clone().filter(|t| !t.is_null());
    let (op, value, to) = match (field.as_str(), x.op.as_str()) {
        // A year range: both ends, from, or up to
        ("year", "" | "between" | "at_least" | "at_most") => match (x.value.is_null(), to) {
            (false, Some(to)) => ("between", x.value.clone(), Some(to)),
            (true, Some(to)) => ("at_most", to, None),
            _ if x.op == "at_most" => ("at_most", x.value.clone(), None),
            _ => ("at_least", x.value.clone(), None),
        },
        (_, "between") if to.is_none() => ("at_least", x.value.clone(), None),
        (_, "") => (
            match field.as_str() {
                "bookmarked" | "tag" | "format" => "is",
                "plays" => "at_least",
                "last_played" => "within_days",
                _ => "contains",
            },
            x.value.clone(),
            to,
        ),
        (_, op) => (op, x.value.clone(), to),
    };
    pubky_music_specs::MusicFeedRule {
        field,
        op: op.to_string(),
        value,
        to,
        extra: Default::default(),
    }
}

/// Writes (or rewrites) the smart playlist's music feed using the caller's captured owner session.
pub(crate) async fn save_feed_for(
    s: &Arc<NodeState>,
    sync: Option<&Arc<crate::sync::PubkySync>>,
    p: &SmartPlaylist,
) -> Result<FeedRef, String> {
    let sync = sync.ok_or("Sign in with Pubky to save tags from the network as a feed")?;
    if sync.is_retired() {
        return Err("Pubky owner account changed meanwhile".into());
    }
    let (id, created_at) = feed_id(p, pm_pubky::ids::now_micros());
    let feed = as_feed(s, p, created_at)?;
    feed.validate(Some(&id), true)?;
    let (private, _) = pubky_music_specs::MusicFeed::paths(&id)?;
    sync.homeserver()
        .write_object(sync.session(), &private, &feed)
        .await
        .map_err(|e| format!("your homeserver: {e}"))?;
    Ok(FeedRef {
        uri: format!("pubky://{}{private}", raw_key(sync.z32())),
        id,
        public: false,
    })
}

/// The feed's id and `created_at`: a rewrite keeps both (the id is a timestamp id of the first
/// save, so that is when it was created); a new feed takes `now`'s.
fn feed_id(p: &SmartPlaylist, now: i64) -> (String, i64) {
    match &p.feed {
        Some(f) => (f.id.clone(), pm_pubky::v1::micros_of(&f.id).unwrap_or(now)),
        None => (pm_pubky::v1::id_of(now), now),
    }
}

/// Deletes the smart playlist's music feed (both copies) using the owner session that owns it.
pub(crate) async fn delete_feed_with(
    sync: Option<&Arc<crate::sync::PubkySync>>,
    f: &FeedRef,
) -> Result<(), String> {
    let sync = sync.ok_or("not signed in with Pubky")?;
    if sync.is_retired() {
        return Err("Pubky owner account changed meanwhile".into());
    }
    let (private, public) = pubky_music_specs::MusicFeed::paths(&f.id)?;
    for path in [private, public] {
        if let Err(e) = sync.homeserver().delete(sync.session(), &path).await {
            if !e.to_string().contains("404") {
                return Err(format!("your homeserver: {e}"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::smart::Rule;
    use serde_json::json;

    fn rule(v: serde_json::Value) -> Rule {
        serde_json::from_value(v).unwrap()
    }

    /// Review of #159, M1: a rule the node takes (no op; a range with no upper end) is one the
    /// spec takes too, with the op the node applies, so a save doesn't fail.
    #[test]
    fn every_rule_the_node_takes_is_one_the_feed_takes() {
        for (given, op, value, to) in [
            (
                json!({"field": "genre", "value": "techno"}),
                "contains",
                json!("techno"),
                None,
            ),
            (
                json!({"field": "favourite", "value": true}),
                "is",
                json!(true),
                None,
            ),
            (json!({"field": "plays", "value": 3}), "at_least", json!(3), None),
            (
                json!({"field": "last_played", "value": 30}),
                "within_days",
                json!(30),
                None,
            ),
            (
                json!({"field": "year", "op": "between", "value": 1990, "to": null}),
                "at_least",
                json!(1990),
                None,
            ),
            (
                json!({"field": "year", "op": "between", "value": 1990, "to": 1999}),
                "between",
                json!(1990),
                Some(json!(1999)),
            ),
            (
                json!({"field": "year", "value": null, "to": 1999}),
                "at_most",
                json!(1999),
                None,
            ),
            (
                json!({"field": "plays", "op": "between", "value": 2}),
                "at_least",
                json!(2),
                None,
            ),
            (
                json!({"field": "plays", "op": "at_most", "value": 2}),
                "at_most",
                json!(2),
                None,
            ),
        ] {
            let r = feed_rule(&rule(given.clone()));
            assert_eq!((r.op.as_str(), &r.value, &r.to), (op, &value, &to), "{given}");
            let feed: pubky_music_specs::MusicFeed = serde_json::from_value(json!({
                "feed": {"reach": "following", "sort": "random", "content": "songs", "layout": "list",
                         "tags": ["night"], "rules": [r]},
                "name": "x", "created_at": 1
            }))
            .unwrap();
            feed.validate(None, true)
                .unwrap_or_else(|e| panic!("{given}: {e}"));
        }
    }

    /// Review of #159, L7: rewriting a smart playlist's feed keeps when it was created (the first
    /// save's), instead of saying it was created at every edit.
    #[test]
    fn a_rewritten_feed_keeps_its_created_at() {
        let first = 1_790_000_000_000_000;
        let later = first + 86_400_000_000;
        let mut p: crate::smart::SmartPlaylist = serde_json::from_value(
            json!({"id": "s1", "name": "Mine", "reach": "following", "tags": ["chill"]}),
        )
        .unwrap();
        let (id, created) = feed_id(&p, first);
        assert_eq!(created, first, "a new feed is created now");
        p.feed = Some(super::FeedRef {
            uri: format!("pubky://x/priv/music/v1/feeds/{id}.json"),
            id: id.clone(),
            public: false,
        });
        assert_eq!(
            feed_id(&p, later),
            (id, first),
            "a rewrite keeps the id and its time"
        );
    }

    #[tokio::test]
    async fn wot_network_caches_filters_reach_set_keeps_songs_on_404_and_remembers_refusal() {
        use axum::{
            body::Body,
            extract::{Path, Query},
            http::{Request, StatusCode},
            response::IntoResponse,
            routing::{get, post},
            Json, Router,
        };
        use http_body_util::BodyExt;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use tower::ServiceExt;

        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const STRANGER: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const SONG_URI: &str = "https://tidal.com/track/777111";

        let search_hits = Arc::new(AtomicUsize::new(0));
        let reach_404 = Arc::new(AtomicBool::new(false));
        let refuse_wot = Arc::new(AtomicBool::new(false));
        let user_mode = Arc::new(Mutex::new(String::from("follows")));
        let seen_reaches = Arc::new(Mutex::new(Vec::<Option<String>>::new()));

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get({
                    let search_hits = search_hits.clone();
                    let refuse_wot = refuse_wot.clone();
                    let seen_reaches = seen_reaches.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let search_hits = search_hits.clone();
                        let refuse_wot = refuse_wot.clone();
                        let seen_reaches = seen_reaches.clone();
                        async move {
                            search_hits.fetch_add(1, Ordering::SeqCst);
                            seen_reaches.lock().unwrap().push(q.get("reach").cloned());
                            if refuse_wot.load(Ordering::SeqCst) {
                                return (
                                    StatusCode::BAD_REQUEST,
                                    Json(serde_json::json!({"error": "wot_2 is not supported"})),
                                )
                                    .into_response();
                            }
                            if q.get("tags")
                                .map(String::as_str)
                                .is_some_and(|t| t.starts_with("emptytag"))
                            {
                                return Json(serde_json::json!({"items": []})).into_response();
                            }
                            Json(serde_json::json!({
                                "items": [{
                                    "id": "w1",
                                    "uri": SONG_URI,
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Wot Dub",
                                    "artist": "King"
                                }]
                            }))
                            .into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(|| async {
                    Json(serde_json::json!({
                        "resource": {"id": "r1", "uri": SONG_URI},
                        "tags": [
                            {"label": "dub", "taggers": [ANA, STRANGER], "taggers_count": 2},
                            {"label": "house", "taggers": [ANA, STRANGER], "taggers_count": 2}
                        ]
                    }))
                }),
            )
            .route(
                "/nexus/v1/user/{id}/reach-set",
                get({
                    let reach_404 = reach_404.clone();
                    move |Path(_id): Path<String>| {
                        let reach_404 = reach_404.clone();
                        async move {
                            if reach_404.load(Ordering::SeqCst) {
                                return (StatusCode::NOT_FOUND, "not found").into_response();
                            }
                            Json(serde_json::json!({"authors": [ANA], "truncated": false})).into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get({
                    let user_mode = user_mode.clone();
                    move || {
                        let user_mode = user_mode.clone();
                        async move {
                            let mode = user_mode.lock().unwrap().clone();
                            match mode.as_str() {
                                "error" => (
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    Json(serde_json::json!({"error": "nexus down"})),
                                )
                                    .into_response(),
                                "timeout" => {
                                    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
                                    Json(serde_json::json!({
                                        "details": {"id": ME, "name": "Me", "links": []},
                                        "counts": {"followers": 0, "following": 2}
                                    }))
                                    .into_response()
                                }
                                "nobody" => Json(serde_json::json!({
                                    "details": {"id": ME, "name": "Me", "links": []},
                                    "counts": {"followers": 0, "following": 0}
                                }))
                                .into_response(),
                                "not_found" => (
                                    StatusCode::NOT_FOUND,
                                    Json(serde_json::json!({"error": "not found"})),
                                )
                                    .into_response(),
                                _ => Json(serde_json::json!({
                                    "details": {"id": ME, "name": "Me", "links": []},
                                    "counts": {"followers": 0, "following": 2}
                                }))
                                .into_response(),
                            }
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|Json(b): Json<serde_json::Value>| async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                    let list: Vec<_> = ids
                        .into_iter()
                        .filter_map(|id| match id.as_str() {
                            ANA => Some(serde_json::json!({
                                "details": {"id": ANA, "name": "Ana", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })),
                            STRANGER => Some(serde_json::json!({
                                "details": {"id": STRANGER, "name": "Stranger", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })),
                            _ => None,
                        })
                        .collect();
                    Json(list)
                }),
            );
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let cfg = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, cfg).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some(ME));

        // 1. Feed serialization validates `"reach": "wot"`
        let p = SmartPlaylist {
            id: "s-wot".into(),
            name: "Net Dub".into(),
            rules: serde_json::from_value(json!({"reach": "wot", "tags": ["dub"]})).unwrap(),
            feed: None,
        };
        let feed = as_feed(&s, &p, 1).unwrap();
        feed.validate(None, true).unwrap();
        assert_eq!(serde_json::to_value(&feed.feed.reach).unwrap(), "wot");

        // 2. Queries `reach=wot_2`, filters `tagged_by` strictly to reach-set (`Ana`, not `Stranger`), and caches repeat calls
        let ans = network(&s, &p.rules).await.unwrap();
        assert_eq!(ans.items.len(), 1);
        assert_eq!(ans.items[0].tagged_by.len(), 1);
        assert_eq!(ans.items[0].tagged_by[0].key, ANA);
        assert_eq!(ans.items[0].tagged_by[0].name.as_deref(), Some("Ana"));
        assert_eq!(ans.items[0].taggers_count, 1);
        assert_eq!(search_hits.load(Ordering::SeqCst), 1);

        let ans_cached = network(&s, &p.rules).await.unwrap();
        assert_eq!(ans_cached.items.len(), 1);
        assert_eq!(
            search_hits.load(Ordering::SeqCst),
            1,
            "second preview must reuse cached wot answer without hitting Pinakes"
        );

        // 2b. Empty `wot`: Nexus error & timeout report "Pubky did not answer..." and are NOT cached;
        // once Nexus recovers, the immediate repeat returns "follows nobody" / "Your network has no music..."
        *user_mode.lock().unwrap() = "error".into();
        let rules_err: Rules = serde_json::from_value(json!({"reach": "wot", "tags": ["emptytag"]})).unwrap();
        let err_nex = network(&s, &rules_err).await.unwrap_err();
        assert!(
            err_nex.note.contains("Pubky did not answer"),
            "Nexus error must not say network has no music: {err_nex:?}"
        );
        *user_mode.lock().unwrap() = "nobody".into();
        let ans_nobody = network(&s, &rules_err).await.unwrap();
        assert!(
            ans_nobody
                .note
                .as_deref()
                .unwrap_or("")
                .contains("follows nobody"),
            "after Nexus recovery, immediate retry must report follows nobody (not cached error): {ans_nobody:?}"
        );

        *user_mode.lock().unwrap() = "timeout".into();
        let rules_to: Rules =
            serde_json::from_value(json!({"reach": "wot", "tags": ["emptytagto"]})).unwrap();
        let err_to = network(&s, &rules_to).await.unwrap_err();
        assert!(
            err_to.note.contains("Pubky did not answer in time"),
            "Nexus timeout must say Pubky did not answer in time: {err_to:?}"
        );
        *user_mode.lock().unwrap() = "follows".into();
        let ans_follows = network(&s, &rules_to).await.unwrap();
        assert_eq!(
            ans_follows.note.as_deref(),
            Some("Your network has no music with these tags yet."),
            "after Nexus timeout recovery, immediate retry must report empty network: {ans_follows:?}"
        );

        // 3. When `/v1/user/{id}/reach-set` is 404 (uncached viewer `OTHER`), songs STILL come with nobody named wrongly
        const OTHER: &str = "ogjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        s.set_test_owner(Some(OTHER));
        reach_404.store(true, Ordering::SeqCst);
        let rules_b: Rules = serde_json::from_value(json!({"reach": "wot", "tags": ["house"]})).unwrap();
        let ans_404 = network(&s, &rules_b).await.unwrap();
        assert_eq!(ans_404.items.len(), 1);
        assert!(
            ans_404.items[0].tagged_by.is_empty() && ans_404.items[0].taggers_count == 0,
            "404 reach-set must keep songs while naming nobody wrongly: {:?}",
            ans_404.items[0].tagged_by
        );
        s.set_test_owner(Some(ME));

        // 4. Refused `wot_2` (400) is remembered per Pinakes address and NEVER falls back to everyone
        refuse_wot.store(true, Ordering::SeqCst);
        let rules_c: Rules = serde_json::from_value(json!({"reach": "wot", "tags": ["techno"]})).unwrap();
        let before = search_hits.load(Ordering::SeqCst);
        let err1 = network(&s, &rules_c).await.unwrap_err();
        assert!(err1.note.contains("My network"), "{err1:?}");
        assert_eq!(search_hits.load(Ordering::SeqCst), before + 1);
        assert!(
            seen_reaches
                .lock()
                .unwrap()
                .iter()
                .all(|r| r.as_deref() == Some("wot_2")),
            "must never fall back to reach=None (everyone): {:?}",
            *seen_reaches.lock().unwrap()
        );
        // Second call uses per-address memo without issuing another Pinakes request
        let rules_d: Rules = serde_json::from_value(json!({"reach": "wot", "tags": ["jazz"]})).unwrap();
        let err2 = network(&s, &rules_d).await.unwrap_err();
        assert!(err2.note.contains("My network"), "{err2:?}");
        assert_eq!(
            search_hits.load(Ordering::SeqCst),
            before + 1,
            "remembered wot_2 refusal avoids repeat Pinakes request"
        );

        // 5. Unknown reach saved in storage (older version simulation) stays unchanged in GET /smart and returns note in /tracks
        {
            let lib = s.library.lock().unwrap();
            lib.set_setting(
                "smart.legacy-fut",
                &serde_json::json!({
                    "id": "legacy-fut",
                    "name": "Future Mix",
                    "reach": "wot_3",
                    "tags": ["dub"]
                })
                .to_string(),
            )
            .unwrap();
        }
        let app = crate::router(s.clone());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/smart/legacy-fut/tracks")
                    .header("authorization", "Bearer s3cret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["playlist"]["reach"], "wot_3");
        assert_eq!(body["matched"], 0);
        assert!(
            body["network_note"]
                .as_str()
                .unwrap_or("")
                .contains("can\u{2019}t fill"),
            "{body}"
        );
    }

    #[tokio::test]
    async fn reach_all_cache_does_not_leak_owner_plays_from_to_listener() {
        use axum::{routing::get, Json};
        use std::sync::atomic::{AtomicUsize, Ordering};

        const TIDAL_TRACK: &str = "https://tidal.com/track/999001";
        let hits = Arc::new(AtomicUsize::new(0));
        let mock = axum::Router::new()
            .route(
                "/v1/search",
                get({
                    let hits = hits.clone();
                    move || {
                        let hits = hits.clone();
                        async move {
                            hits.fetch_add(1, Ordering::SeqCst);
                            Json(serde_json::json!({
                                "items": [{
                                    "id": "t999",
                                    "uri": TIDAL_TRACK,
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Tidal Only",
                                    "artist": "Producer",
                                    "site": "TIDAL"
                                }]
                            }))
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(|| async {
                    Json(serde_json::json!({
                        "resource": { "id": "r999", "uri": TIDAL_TRACK },
                        "tags": []
                    }))
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let cfg = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, cfg).await;
        s.set_contact("test@example.org").unwrap();
        // Owner has a TIDAL sign-in; listener Ann has none.
        crate::tidal_unofficial::update(&s, &crate::accounts::Who::Owner, |st| {
            st.enabled = true;
            st.session = Some(pm_sources::tidal::full::Session {
                access_token: "tok".into(),
                expires_at: 4_000_000_000,
                country: "CH".into(),
                ..Default::default()
            });
        });
        let rules: Rules = serde_json::from_value(json!({
            "reach": "all",
            "tags": ["cacheleak999"]
        }))
        .unwrap();

        let owner_ans = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, network(&s, &rules))
            .await
            .unwrap();
        assert_eq!(
            owner_ans.items[0].plays_from.as_ref().map(|p| p.service.as_str()),
            Some("tidal")
        );

        let ann_who =
            crate::accounts::Who::Listener("o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy".into());
        let ann_ans = crate::accounts::ASKING
            .scope(ann_who, network(&s, &rules))
            .await
            .unwrap();
        assert!(
            ann_ans.items[0].plays_from.is_none(),
            "owner's TIDAL plays_from must never leak via reach=all cache to listener: {:?}",
            ann_ans.items[0]
        );
    }
}
