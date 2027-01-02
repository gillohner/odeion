//! Podcasts on the node: delegates RSS parsing, show search, and views to `pm_sources::podcasts`,
//! keeping node-side storage, background zone position tracking, and gPodder sync hooks.

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::Json;
use pm_zones::{Insert, QueueItem, ZoneId};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

pub use pm_sources::podcasts::{
    episode_id, episode_view, feed_from_show_id, feed_id, find_episode, hit_from_show, item_from_feed,
    newest_episodes, now_unix as now, parse_duration, parse_feed, show_id, shows_from_itunes,
    shows_from_pinakes, summary, Episode, EpisodeView, Episodes, Feed, FeedView, Link, Progress, Show,
    Subscription, Subscriptions, DEFAULT_ITUNES, FEEDS_SETTING as FEEDS, FEED_MAX, PROGRESS_EVERY,
    PROGRESS_SETTING as PROGRESS, REFRESH_EVERY, SOURCE_ID,
};

pub(crate) fn documents() -> std::sync::MutexGuard<'static, ()> {
    static L: std::sync::Mutex<()> = std::sync::Mutex::new(());
    L.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn load<T: for<'de> Deserialize<'de> + Default>(s: &NodeState, key: &str) -> T {
    let lib = s.library.lock().expect("library poisoned");
    lib.get_setting(key)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default()
}

pub(crate) fn store<T: Serialize>(s: &NodeState, key: &str, v: &T) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    lib.set_setting(key, &serde_json::to_string(v).expect("serialize"))?;
    Ok(())
}

pub(crate) fn feeds(s: &NodeState) -> Vec<Feed> {
    load(s, FEEDS)
}

pub(crate) fn progress(s: &NodeState) -> HashMap<String, Progress> {
    load(s, PROGRESS)
}

pub(crate) async fn fetch_feed(s: &NodeState, url: &str) -> Result<Feed, ApiError> {
    Ok(pm_sources::podcasts::fetch_feed(&s.http_client(), url).await?)
}

pub async fn search_shows(s: &NodeState, term: &str, limit: u32) -> Result<Vec<Show>, ApiError> {
    let subscribed: Vec<String> = feeds(s).into_iter().map(|f| f.url).collect();
    Ok(pm_sources::podcasts::search_shows_with_clients(
        &s.http_client_with_contact(),
        &s.http_client(),
        &s.pinakes_base(),
        DEFAULT_ITUNES,
        term,
        limit,
        &subscribed,
    )
    .await?)
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct SearchQuery {
    pub q: String,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Shows {
    pub shows: Vec<Show>,
}

pub(crate) async fn search(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<SearchQuery>,
) -> ApiResult<Shows> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let term = q.q.trim();
    if term.is_empty() {
        return Err(ApiError::bad_request("q is required"));
    }
    Ok(Json(Shows {
        shows: search_shows(&s, term, q.limit.unwrap_or(20).clamp(1, 50)).await?,
    }))
}

pub(crate) async fn subscriptions(State(s): State<Arc<NodeState>>) -> ApiResult<Subscriptions> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let prog = progress(&s);
    Ok(Json(Subscriptions {
        subscriptions: feeds(&s).iter().map(|f| summary(f, &prog)).collect(),
    }))
}

#[derive(Debug, Clone, Deserialize)]
pub struct Subscribe {
    pub feed: String,
}

pub(crate) async fn subscribe(
    State(s): State<Arc<NodeState>>,
    Json(b): Json<Subscribe>,
) -> ApiResult<Subscription> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let url = feed_from_show_id(&b.feed).unwrap_or_else(|| b.feed.trim().to_string());
    let f = fetch_feed(&s, &url).await?;
    {
        let _docs = documents();
        let mut all = feeds(&s);
        all.retain(|x| x.id != f.id);
        all.insert(0, f.clone());
        store(&s, FEEDS, &all)?;
        crate::gpodder::note_subscribed(&s, &f.url);
    }
    tracing::info!(feed = %f.url, episodes = f.episodes.len(), "podcast subscribed");
    Ok(Json(summary(&f, &progress(&s))))
}

pub(crate) async fn unsubscribe(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> ApiResult<Subscriptions> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let all = {
        let _docs = documents();
        let mut all = feeds(&s);
        let Some(gone) = all.iter().position(|f| f.id == id).map(|i| all.remove(i)) else {
            return Err(ApiError::not_found(format!("no subscription {id}")));
        };
        store(&s, FEEDS, &all)?;
        crate::gpodder::note_unsubscribed(&s, &gone.url);
        all
    };
    let prog = progress(&s);
    Ok(Json(Subscriptions {
        subscriptions: all.iter().map(|f| summary(f, &prog)).collect(),
    }))
}

pub(crate) async fn subscription(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> ApiResult<FeedView> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let f = feeds(&s)
        .into_iter()
        .find(|f| f.id == id)
        .ok_or_else(|| ApiError::not_found(format!("no subscription {id}")))?;
    let prog = progress(&s);
    Ok(Json(FeedView {
        subscription: summary(&f, &prog),
        description: f.description.clone(),
        link: f.link.clone(),
        items: f.episodes.iter().map(|e| episode_view(&f, e, &prog)).collect(),
    }))
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct NewQuery {
    #[serde(default)]
    pub limit: Option<u32>,
}

pub(crate) async fn newest(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<NewQuery>,
) -> ApiResult<Episodes> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let prog = progress(&s);
    let episodes = newest_episodes(&feeds(&s), &prog, q.limit.unwrap_or(20).clamp(1, 100) as usize);
    Ok(Json(Episodes { episodes }))
}

pub(crate) async fn refresh_route(State(s): State<Arc<NodeState>>) -> ApiResult<Subscriptions> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    refresh_all(&s).await;
    let prog = progress(&s);
    Ok(Json(Subscriptions {
        subscriptions: feeds(&s).iter().map(|f| summary(f, &prog)).collect(),
    }))
}

pub async fn refresh_all(s: &NodeState) {
    let current = feeds(s);
    let mut fresh: Vec<Feed> = Vec::with_capacity(current.len());
    for f in &current {
        match fetch_feed(s, &f.url).await {
            Ok(n) => fresh.push(n),
            Err(e) => {
                tracing::info!(feed = %f.url, "podcast refresh failed: {}", e.message);
                fresh.push(f.clone());
            }
        }
    }
    let _docs = documents();
    let now_list = feeds(s);
    fresh.retain(|f| now_list.iter().any(|n| n.id == f.id));
    for f in now_list {
        if !fresh.iter().any(|x| x.id == f.id) {
            fresh.push(f);
        }
    }
    if let Err(e) = store(s, FEEDS, &fresh) {
        tracing::warn!("podcast refresh not saved: {}", e.message);
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlayEpisode {
    pub zone: String,
    pub episode: String,
    #[serde(default)]
    pub restart: bool,
}

fn queue_item(f: &Feed, e: &Episode) -> QueueItem {
    let mut item = QueueItem::new(e.url.clone());
    item.title = Some(e.title.clone());
    item.artist = Some(f.author.clone().unwrap_or_else(|| f.title.clone()));
    item.album = Some(f.title.clone());
    item.duration_ms = e.duration_ms;
    item.image = e.image.clone().or_else(|| f.image.clone());
    item
}

pub(crate) async fn play(State(s): State<Arc<NodeState>>, Json(b): Json<PlayEpisode>) -> ApiResult<Enqueued> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let zone = s
        .zones
        .get(&ZoneId::new(&b.zone))
        .ok_or_else(|| ApiError::not_found(format!("no zone {}", b.zone)))?;
    let (f, e) = find_episode(&feeds(&s), &b.episode)
        .ok_or_else(|| ApiError::not_found(format!("no episode {}", b.episode)))?;
    let resume = if b.restart {
        0
    } else {
        progress(&s)
            .get(&e.id)
            .filter(|p| !p.played)
            .map(|p| p.position_ms)
            .unwrap_or(0)
    };
    zone.stop();
    zone.clear();
    let ids = zone.enqueue(vec![queue_item(&f, &e)], Insert::End);
    zone.play_index(0);
    if resume > 5_000 {
        zone.seek_ms(resume);
    }
    Ok(Json(Enqueued { ids }))
}

#[derive(Debug, Clone, Deserialize)]
pub struct SetProgress {
    #[serde(default)]
    pub position_ms: Option<u64>,
    #[serde(default)]
    pub played: Option<bool>,
}

pub(crate) async fn set_progress(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(b): Json<SetProgress>,
) -> ApiResult<Progress> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    find_episode(&feeds(&s), &id).ok_or_else(|| ApiError::not_found(format!("no episode {id}")))?;
    let _docs = documents();
    let mut prog = progress(&s);
    let p = prog.entry(id).or_default();
    if let Some(ms) = b.position_ms {
        p.position_ms = ms;
    }
    if let Some(played) = b.played {
        p.played = played;
        if !played && b.position_ms.is_none() {
            p.position_ms = 0;
        }
    }
    p.updated = now();
    let out = *p;
    store(&s, PROGRESS, &prog)?;
    Ok(Json(out))
}

pub fn spawn_background(s: &Arc<NodeState>) {
    let weak = Arc::downgrade(s);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(PROGRESS_EVERY);
        let mut last_refresh = std::time::Instant::now();
        loop {
            tick.tick().await;
            let Some(s) = weak.upgrade() else { return };
            if !s.source_enabled(SOURCE_ID) {
                continue;
            }
            record_positions(&s);
            if last_refresh.elapsed() >= REFRESH_EVERY && !feeds(&s).is_empty() {
                last_refresh = std::time::Instant::now();
                refresh_all(&s).await;
            }
        }
    });
}

fn record_positions(s: &NodeState) {
    let _docs = documents();
    let playing: Vec<(String, u64, Option<u64>)> = s
        .zones
        .list()
        .into_iter()
        .filter_map(|z| {
            let np = z.now_playing?;
            Some((
                np.item.uri,
                np.position_ms,
                np.duration_ms.or(np.item.duration_ms),
            ))
        })
        .collect();
    if playing.is_empty() {
        return;
    }
    let all = feeds(s);
    let by_url: HashMap<&str, &Episode> = all
        .iter()
        .flat_map(|f| f.episodes.iter().map(|e| (e.url.as_str(), e)))
        .collect();
    let mut prog = progress(s);
    let mut changed = false;
    for (uri, pos, dur) in playing {
        let Some(e) = by_url.get(uri.as_str()) else {
            continue;
        };
        let p = prog.entry(e.id.clone()).or_default();
        let played = dur
            .or(e.duration_ms)
            .is_some_and(|d| d > 0 && pos * 100 >= d * 95);
        if p.position_ms != pos || (played && !p.played) {
            p.position_ms = pos;
            p.played |= played;
            p.updated = now();
            changed = true;
        }
    }
    if changed {
        if let Err(e) = store(s, PROGRESS, &prog) {
            tracing::debug!("podcast progress not saved: {}", e.message);
        }
    }
}

pub struct Podcasts;

#[async_trait::async_trait]
impl StreamingService for Podcasts {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play"]
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        let n = feeds(s).len();
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Podcasts".into(),
            description: if n == 0 {
                "Any podcast with an RSS feed: search, subscribe, resume where you left off; no account"
                    .into()
            } else {
                format!(
                    "{n} subscription{}; any podcast with an RSS feed, no account",
                    if n == 1 { "" } else { "s" }
                )
            },
            status: "ready".into(),
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        Ok(search_shows(s, term, limit)
            .await?
            .into_iter()
            .map(hit_from_show)
            .collect())
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        let f = pm_sources::podcasts::resolve_feed(&s.http_client(), &feeds(s), id).await?;
        Ok(item_from_feed(&f))
    }

    async fn item_json(&self, s: &NodeState, id: &str) -> Result<serde_json::Value, ApiError> {
        let list = feeds(s);
        let f = pm_sources::podcasts::resolve_feed(&s.http_client(), &list, id).await?;
        Ok(pm_sources::podcasts::item_json(&f, &list, &progress(s), |e| {
            e.url.clone()
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;

    const FEED: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title>Test &amp; Show</title>
  <link>https://show.example/</link>
  <description><![CDATA[<p>A <b>show</b> about things.</p>]]></description>
  <itunes:author>Jane Host</itunes:author>
  <itunes:image href="https://show.example/cover.jpg"/>
  <item>
    <title>Episode 1</title>
    <guid isPermaLink="false">ep-1</guid>
    <pubDate>Mon, 05 Oct 2026 08:00:00 +0000</pubDate>
    <enclosure url="https://cdn.example/ep1.mp3" length="123" type="audio/mpeg"/>
    <itunes:duration>1:02:03</itunes:duration>
  </item>
  <item>
    <title>Episode 2</title>
    <guid>ep-2</guid>
    <pubDate>Mon, 12 Oct 2026 08:00:00 +0000</pubDate>
    <enclosure url="https://cdn.example/ep2.m4a" type="audio/mp4"/>
    <itunes:duration>2730</itunes:duration>
    <itunes:image href="https://show.example/ep2.jpg"/>
    <description>Second &lt;i&gt;one&lt;/i&gt;</description>
  </item>
  <item><title>No audio</title><guid>x</guid></item>
</channel></rss>"#;

    #[test]
    fn rss_feeds_parse() {
        let f = parse_feed("https://show.example/feed.xml", FEED).unwrap();
        assert_eq!(f.title, "Test & Show");
        assert_eq!(f.episodes.len(), 2);
        assert_eq!(f.episodes[0].title, "Episode 2");
        assert_eq!(f.episodes[1].duration_ms, Some(3_723_000));
        assert_eq!(
            f.episodes[1].id,
            episode_id(&feed_id("https://show.example/feed.xml"), "ep-1")
        );
        assert!(parse_feed("https://x", "<html><body>no</body></html>").is_err());
    }

    #[test]
    fn search_results_become_shows_with_feeds() {
        let pinakes = serde_json::json!({"items": [
            {"uri": "https://podcasts.apple.com/us/podcast/x/id1", "type": "PodcastSeries", "name": "Show X", "site": "Apple Podcasts",
             "image": "https://img/x.jpg", "group": {"id": "g1"},
             "also_on": [{"uri": "https://feeds.example/x.xml", "site": "feeds.example"}]},
            {"uri": "https://podcasts.apple.com/us/podcast/y/id2", "type": "PodcastSeries", "name": "No feed", "group": {"id": "g2"}, "also_on": []}
        ]});
        let shows = shows_from_pinakes(&pinakes);
        assert_eq!(shows.len(), 1);
        assert_eq!(shows[0].feed, "https://feeds.example/x.xml");
        assert_eq!(parse_duration("45:30"), Some(2_730_000));
        assert_eq!(parse_duration(""), None);
    }

    fn serve_once(answer: String) -> String {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/feed.xml", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { return };
                let mut req = [0u8; 4096];
                let _ = c.read(&mut req);
                let _ = c.write_all(answer.as_bytes());
            }
        });
        url
    }

    #[tokio::test]
    async fn a_feed_longer_than_the_limit_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        let url = serve_once(format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            FEED_MAX + 1
        ));
        let e = fetch_feed(&s, &url).await.unwrap_err();
        assert_eq!(e.status, StatusCode::BAD_GATEWAY);
        assert!(e.message.contains("longer than 32768 KiB"), "{}", e.message);
        let url = serve_once(format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}"));
        let f = fetch_feed(&s, &url).await.unwrap();
        assert_eq!(f.title, "Test & Show");
    }

    #[tokio::test]
    async fn node_podcast_source_item_carries_subscription_and_episode_state() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        let url = serve_once(format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}"));
        let feed = parse_feed(&url, FEED).unwrap();
        let feed_id_val = feed.id.clone();
        let ep_id_val = feed.episodes[0].id.clone();
        store(&s, FEEDS, &vec![feed]).unwrap();
        let mut prog = HashMap::new();
        prog.insert(
            ep_id_val.clone(),
            Progress {
                position_ms: 42_000,
                played: false,
                updated: 1,
            },
        );
        store(&s, PROGRESS, &prog).unwrap();

        let item = Podcasts.item_json(&s, &feed_id_val).await.unwrap();
        assert_eq!(item["subscribed"], true);
        assert_eq!(item["feed_id"], feed_id_val);
        assert_eq!(item["feed_url"], url);
        assert_eq!(item["tracks"][0]["ep_id"], ep_id_val);
        assert_eq!(item["tracks"][0]["position_ms"], 42_000);
        assert_eq!(item["tracks"][0]["played"], false);
    }

    #[tokio::test]
    async fn refresh_preserves_id_and_updates_non_canonical_subscription() {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;

        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = hits.clone();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { return };
                let mut req = [0u8; 4096];
                let _ = c.read(&mut req);
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let answer = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}");
                let _ = c.write_all(answer.as_bytes());
            }
        });

        let old_url = format!("http://127.000.000.001:{}/./feed.xml", addr.port());
        let mut old_feed = parse_feed(&old_url, FEED).unwrap();
        old_feed.refreshed = 100;
        old_feed.episodes.retain(|e| e.title == "Episode 1");
        let old_id = old_feed.id.clone();
        let old_ep1 = old_feed.episodes[0].id.clone();
        store(&s, FEEDS, &vec![old_feed]).unwrap();
        let mut prog = HashMap::new();
        prog.insert(
            old_ep1.clone(),
            Progress {
                position_ms: 60_000,
                played: false,
                updated: 200,
            },
        );
        store(&s, PROGRESS, &prog).unwrap();

        refresh_all(&s).await;
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let stored = feeds(&s);
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].id, old_id, "feed id must stay stable across refresh");
        assert_eq!(
            stored[0].url, old_url,
            "stored feed url spelling must stay stable"
        );
        assert!(stored[0].refreshed > 100, "refreshed timestamp must update");
        assert_eq!(stored[0].episodes.len(), 2, "new episode must be stored in place");
        let item = Podcasts.item_json(&s, &old_id).await.unwrap();
        assert_eq!(item["tracks"][1]["ep_id"], old_ep1);
        assert_eq!(item["tracks"][1]["position_ms"], 60_000);
    }

    #[tokio::test]
    async fn podcast_feed_request_carries_no_contact() {
        use std::io::{Read, Write};

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        s.set_contact("owner@example.org").unwrap();

        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/feed.xml", l.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            if let Ok((mut c, _)) = l.accept() {
                let mut req = [0u8; 4096];
                let n = c.read(&mut req).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&req[..n]).into_owned());
                let answer = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}");
                let _ = c.write_all(answer.as_bytes());
            }
        });

        let feed = fetch_feed(&s, &url).await.unwrap();
        assert_eq!(feed.title, "Test & Show");
        let raw = rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        let ua = raw
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("user-agent:"))
            .expect("User-Agent header sent");
        assert!(ua.to_ascii_lowercase().contains("pubky-music-node/"), "{ua}");
        assert!(
            !ua.contains("owner@example.org"),
            "contact leaked to podcast host: {ua}"
        );
    }

    #[tokio::test]
    async fn podcast_search_sends_contact_to_pinakes_only() {
        use std::io::{Read, Write};

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        s.set_contact("owner@example.org").unwrap();

        let accept_once = |body: &'static str| {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", l.local_addr().unwrap());
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                if let Ok((mut c, _)) = l.accept() {
                    let mut req = [0u8; 4096];
                    let n = c.read(&mut req).unwrap_or(0);
                    let _ = tx.send(String::from_utf8_lossy(&req[..n]).into_owned());
                    let answer = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}"
                    );
                    let _ = c.write_all(answer.as_bytes());
                }
            });
            (url, rx)
        };

        let (pinakes_url, pinakes_rx) = accept_once(r#"{"items":[]}"#);
        let (itunes_url, itunes_rx) = accept_once(r#"{"results":[]}"#);

        let shows = pm_sources::podcasts::search_shows_with_clients(
            &s.http_client_with_contact(),
            &s.http_client(),
            &pinakes_url,
            &itunes_url,
            "ambient",
            10,
            &[],
        )
        .await
        .unwrap();
        assert!(shows.is_empty());

        let pinakes_req = pinakes_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        let pinakes_ua = pinakes_req
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("user-agent:"))
            .unwrap();
        assert!(pinakes_ua.contains("owner@example.org"), "{pinakes_ua}");

        let itunes_req = itunes_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        let itunes_ua = itunes_req
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("user-agent:"))
            .unwrap();
        assert!(
            itunes_ua.to_ascii_lowercase().contains("pubky-music-node/"),
            "{itunes_ua}"
        );
        assert!(
            !itunes_ua.contains("owner@example.org"),
            "contact leaked to iTunes: {itunes_ua}"
        );
    }
}
