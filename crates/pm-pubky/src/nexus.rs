//! Minimal client for the hosted Nexus API (`/v0`), for the social side
//! of a card: which labels, which taggers. It writes nothing to Nexus except
//! `PUT /v0/ingest/{user}`, which asks it to read a person ([`crate::NexusNotice`]).
//!
//! Shapes verified against staging on 2026-10-19 and kept defensive (`/v0` is
//! unstable): `GET /v0/resource/by-uri?uri=` and `GET /v0/resource/{id}/tags`
//! both return `{ resource: {id, uri, scheme, indexed_at}, tags: [...] }`,
//! while `GET /v0/stream/resources` uses `details` for the same object; the
//! struct accepts both keys.
//!
//! `POST /v0/stream/resources/by_ids` with `uris` is on a branch not yet
//! deployed (handoff from the Pinakes/Nexus work); staging answers 404, which
//! this client reports as [`NexusError::RouteUnavailable`].

use crate::config::PmPubkyConfig;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, thiserror::Error)]
pub enum NexusError {
    #[error("transport: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("not indexed")]
    NotFound,
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("rate limited; retry after {0:?}")]
    RateLimited(Option<Duration>),
    #[error("route not available on this Nexus")]
    RouteUnavailable,
    #[error("Nexus returned {status}: {body}")]
    Status { status: u16, body: String },
    #[error("decode: {0}")]
    Decode(String),
    #[error("answer over {0} bytes")]
    TooLarge(usize),
}

impl From<crate::capped::ReadError> for NexusError {
    fn from(e: crate::capped::ReadError) -> Self {
        match e {
            crate::capped::ReadError::TooLarge { max } => Self::TooLarge(max),
            crate::capped::ReadError::Read(err) => Self::Transport(err),
        }
    }
}

/// The most posts Nexus puts on one page of a stream; it refuses to be asked for more.
pub const STREAM_PAGE: u32 = 50;

/// The largest JSON answer [`NexusClient`] reads before stopping.
pub const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;

/// The largest avatar [`NexusClient::avatar`] reads (a profile picture is far smaller).
pub const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResourceDetails {
    /// 32 lowercase hex chars: Nexus's own id. Join with Pinakes by `uri`.
    pub id: String,
    pub uri: String,
    #[serde(default)]
    pub scheme: Option<String>,
    /// Unix milliseconds.
    #[serde(default)]
    pub indexed_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TagView {
    pub label: String,
    #[serde(default)]
    pub taggers: Vec<String>,
    #[serde(default)]
    pub taggers_count: u64,
    #[serde(default)]
    pub relationship: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResourceView {
    #[serde(alias = "details")]
    pub resource: ResourceDetails,
    #[serde(default)]
    pub tags: Vec<TagView>,
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

impl ResourceView {
    pub fn taggers_for(&self, label: &str) -> Option<&TagView> {
        self.tags.iter().find(|t| t.label == label)
    }

    /// Distinct taggers across all labels, from the (paged) tagger lists.
    pub fn distinct_taggers(&self) -> usize {
        let mut v: Vec<&str> = self
            .tags
            .iter()
            .flat_map(|t| t.taggers.iter().map(String::as_str))
            .collect();
        v.sort_unstable();
        v.dedup();
        v.len()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Taggers {
    #[serde(default)]
    pub users: Vec<String>,
    #[serde(default)]
    pub relationship: bool,
}

/// A Pubky profile as Nexus indexes it (the person's own `/pub/pubky.app/profile.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct UserDetails {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub bio: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    /// A `pubky://…/files/…` link; the avatar itself is served at `/static/avatar/{id}`.
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub links: Vec<UserLink>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct UserLink {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct UserCounts {
    #[serde(default)]
    pub tagged: u64,
    #[serde(default)]
    pub following: u64,
    #[serde(default)]
    pub followers: u64,
    #[serde(default)]
    pub collections: u64,
}

/// How the viewer and this person relate (only with `viewer_id`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Relationship {
    #[serde(default)]
    pub following: bool,
    #[serde(default)]
    pub followed_by: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct UserView {
    pub details: UserDetails,
    #[serde(default)]
    pub counts: UserCounts,
    #[serde(default)]
    pub relationship: Option<Relationship>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HotTag {
    pub label: String,
    #[serde(default)]
    pub taggers_id: Vec<String>,
    #[serde(default)]
    pub tagged_count: u64,
    #[serde(default)]
    pub taggers_count: u64,
}

/// A post as Nexus answers it: the fields the node reads (the rest is ignored).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct PostView {
    pub details: PostDetails,
    #[serde(default)]
    pub counts: PostCounts,
    #[serde(default)]
    pub relationships: PostRelationships,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct PostDetails {
    pub id: String,
    pub author: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub kind: String,
    /// The post's versionless `pubky://` URI.
    #[serde(default)]
    pub uri: String,
    /// Unix milliseconds.
    #[serde(default)]
    pub indexed_at: i64,
    /// The URIs of what is attached to it (`null` when Nexus has none).
    #[serde(default)]
    pub attachments: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct PostCounts {
    #[serde(default)]
    pub replies: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct PostRelationships {
    /// The URI the post replies to.
    #[serde(default)]
    pub replied: Option<String>,
    /// The URI the post embeds.
    #[serde(default)]
    pub reposted: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReachSet {
    #[serde(default)]
    pub authors: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
}

type ReachSetCache = Mutex<HashMap<(String, String, u8), (Instant, ReachSet)>>;

const REACH_SET_TTL: Duration = Duration::from_secs(300);
const MAX_REACH_SET_CACHE: usize = 200;

fn reach_set_cache() -> &'static ReachSetCache {
    static C: OnceLock<ReachSetCache> = OnceLock::new();
    C.get_or_init(Default::default)
}

#[derive(Clone)]
pub struct NexusClient {
    http: reqwest::Client,
    base: String,
}

impl NexusClient {
    pub fn new(config: &PmPubkyConfig) -> Result<Self, NexusError> {
        let http = reqwest::Client::builder()
            .user_agent(config.user_agent())
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            http,
            base: config.nexus_base.trim_end_matches('/').to_string(),
        })
    }

    /// The client for [`Self::ingest`]: only an http(s) address, no redirects (the address holds a
    /// person's key, so it goes to the configured Nexus and nowhere else), and 15 s at most.
    pub(crate) fn for_ingest(config: &PmPubkyConfig) -> Result<Self, NexusError> {
        let base = config.nexus_base.trim().trim_end_matches('/');
        let ok = url::Url::parse(base)
            .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some());
        if !ok {
            return Err(NexusError::BadRequest(
                "nexus_base is not an http(s) address".into(),
            ));
        }
        let http = reqwest::Client::builder()
            .user_agent(config.user_agent())
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            http,
            base: base.to_string(),
        })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    fn url(&self, path: &str) -> String {
        format!("{}/v0{path}", self.base)
    }

    /// Two-hop (or 1..=3) Web of Trust reach set from Nexus `/v1/user/{id}/reach-set?depth=...`.
    pub async fn reach_set(&self, viewer: &str, depth: u8) -> Result<ReachSet, NexusError> {
        let clean = viewer.trim_start_matches("pubky").trim();
        let encoded: String = url::form_urlencoded::byte_serialize(clean.as_bytes()).collect();
        let url = with_query(
            &format!("{}/v1/user/{encoded}/reach-set", self.base),
            &[("depth", &depth.clamp(1, 3).to_string())],
        );
        Self::json(self.http.get(url).send().await?).await
    }

    /// Cached [`Self::reach_set`] (5 min TTL per `(nexus_base, viewer, depth)`); never caches errors.
    pub async fn cached_reach_set(&self, viewer: &str, depth: u8) -> Result<ReachSet, NexusError> {
        let clean = viewer.trim_start_matches("pubky").trim();
        let d = depth.clamp(1, 3);
        let key = (self.base.clone(), clean.to_string(), d);
        if let Some((at, rs)) = reach_set_cache().lock().expect("reach-set cache").get(&key) {
            if at.elapsed() < REACH_SET_TTL {
                return Ok(rs.clone());
            }
        }
        let rs = self.reach_set(clean, d).await?;
        let mut cache = reach_set_cache().lock().expect("reach-set cache");
        if cache.len() >= MAX_REACH_SET_CACHE {
            cache.retain(|_, (at, _)| at.elapsed() < REACH_SET_TTL);
            if cache.len() >= MAX_REACH_SET_CACHE {
                cache.clear();
            }
        }
        cache.insert(key, (Instant::now(), rs.clone()));
        Ok(rs)
    }

    async fn json<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, NexusError> {
        let status = resp.status();
        let is_json = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|c| c.contains("application/json"));
        let retry_after = parse_retry_after(&resp);
        let body = crate::capped::text(resp, MAX_JSON_BYTES).await?;
        match status {
            s if s.is_success() => serde_json::from_str(&body).map_err(|e| {
                NexusError::Decode(format!("{e}: {}", body.chars().take(200).collect::<String>()))
            }),
            StatusCode::NOT_FOUND if is_json => Err(NexusError::NotFound),
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => Err(NexusError::RouteUnavailable),
            StatusCode::BAD_REQUEST => Err(NexusError::BadRequest(error_message(&body))),
            StatusCode::TOO_MANY_REQUESTS => Err(NexusError::RateLimited(retry_after)),
            s => Err(NexusError::Status {
                status: s.as_u16(),
                body: error_message(&body),
            }),
        }
    }

    /// Ask Nexus to read `user` (a z32 public key): `PUT /v0/ingest/{user}`, no body, no sign-in.
    /// Its errors never name the key: the answer's text and the request's address stay out of them.
    pub(crate) async fn ingest(&self, user: &str) -> Result<(), NexusError> {
        let u: String = url::form_urlencoded::byte_serialize(user.as_bytes()).collect();
        let resp = self
            .http
            .put(self.url(&format!("/ingest/{u}")))
            .send()
            .await
            .map_err(|e| NexusError::Transport(e.without_url()))?;
        match resp.status() {
            s if s.is_success() => Ok(()),
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => Err(NexusError::RouteUnavailable),
            StatusCode::TOO_MANY_REQUESTS => Err(NexusError::RateLimited(parse_retry_after(&resp))),
            s => Err(NexusError::Status {
                status: s.as_u16(),
                body: String::new(),
            }),
        }
    }

    /// The resource and its tags for a raw URI (Nexus normalizes it).
    pub async fn resource_by_uri(&self, uri: &str) -> Result<ResourceView, NexusError> {
        let resp = self
            .http
            .get(with_query(&self.url("/resource/by-uri"), &[("uri", uri)]))
            .send()
            .await?;
        Self::json(resp).await
    }

    /// Profiles in one call (`POST /v0/stream/users/by_ids`); people Nexus doesn't know are
    /// left out.
    pub async fn users_by_ids(
        &self,
        ids: &[String],
        viewer: Option<&str>,
    ) -> Result<Vec<UserView>, NexusError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut body = serde_json::json!({ "user_ids": ids });
        if let Some(v) = viewer {
            body["viewer_id"] = Value::String(v.to_string());
        }
        let resp = self
            .http
            .post(self.url("/stream/users/by_ids"))
            .json(&body)
            .send()
            .await?;
        Self::json(resp).await
    }

    /// People whose name starts with `username` (`GET /v0/stream/users/username`), as profiles.
    pub async fn users_by_name(&self, username: &str, limit: u32) -> Result<Vec<UserView>, NexusError> {
        let resp = self
            .http
            .get(with_query(
                &self.url("/stream/users/username"),
                &[("username", username), ("limit", &limit.to_string())],
            ))
            .send()
            .await?;
        Self::json(resp).await
    }

    /// Posts whose text matches `q` (`GET /v0/search/posts/by_content`): their keys, best first.
    pub async fn posts_by_content(&self, q: &str, limit: u32) -> Result<Vec<String>, NexusError> {
        #[derive(Deserialize)]
        struct Hit {
            post_key: String,
        }
        let resp = self
            .http
            .get(with_query(
                &self.url("/search/posts/by_content"),
                &[("q", q), ("limit", &limit.to_string())],
            ))
            .send()
            .await?;
        let hits: Vec<Hit> = Self::json(resp).await?;
        Ok(hits.into_iter().map(|h| h.post_key).collect())
    }

    /// Posts carrying a tag (`GET /v0/search/posts/by_tag/{label}`): their keys. Nexus answers
    /// either keys or `{post_key, …}` objects, depending on its version.
    pub async fn posts_by_tag(&self, label: &str, limit: u32) -> Result<Vec<String>, NexusError> {
        let resp = self
            .http
            .get(with_query(
                &self.url(&format!(
                    "/search/posts/by_tag/{}",
                    url::form_urlencoded::byte_serialize(label.as_bytes()).collect::<String>()
                )),
                &[("limit", &limit.to_string())],
            ))
            .send()
            .await?;
        let raw: Vec<Value> = Self::json(resp).await?;
        Ok(raw
            .into_iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s),
                Value::Object(o) => o.get("post_key").and_then(|k| k.as_str()).map(str::to_string),
                _ => None,
            })
            .collect())
    }

    /// Posts by key (`author:id`), in one call (`POST /v0/stream/posts/by_ids`).
    pub async fn posts_by_ids(&self, keys: &[String]) -> Result<Vec<PostView>, NexusError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let resp = self
            .http
            .post(self.url("/stream/posts/by_ids"))
            .json(&serde_json::json!({ "post_ids": keys }))
            .send()
            .await?;
        Self::json(resp).await
    }

    /// One profile, with the viewer's relationship when given.
    pub async fn user(&self, id: &str, viewer: Option<&str>) -> Result<UserView, NexusError> {
        let mut url = self.url(&format!("/user/{id}"));
        if let Some(v) = viewer {
            url = with_query(&url, &[("viewer_id", v)]);
        }
        Self::json(self.http.get(url).send().await?).await
    }

    /// A person's avatar bytes and media type (`/static/avatar/{id}`, outside `/v0`). Read up to
    /// [`MAX_AVATAR_BYTES`], never more: a larger one is [`NexusError::TooLarge`] as it comes.
    pub async fn avatar(&self, id: &str) -> Result<(Vec<u8>, String), NexusError> {
        let resp = self
            .http
            .get(format!("{}/static/avatar/{id}", self.base))
            .send()
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Err(NexusError::NotFound);
        }
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("image/jpeg")
            .to_string();
        let resp = resp.error_for_status()?;
        let bytes = crate::capped::bytes(resp, MAX_AVATAR_BYTES).await?;
        Ok((bytes, ct))
    }

    /// Tag labels that start with `prefix` (`/v0/search/tags/by_prefix/{prefix}`).
    pub async fn tags_by_prefix(&self, prefix: &str, limit: u32) -> Result<Vec<String>, NexusError> {
        let p: String = url::form_urlencoded::byte_serialize(prefix.as_bytes()).collect();
        let url = with_query(
            &self.url(&format!("/search/tags/by_prefix/{p}")),
            &[("limit", &limit.clamp(1, 40).to_string())],
        );
        Self::json(self.http.get(url).send().await?).await
    }

    /// Live posts replying to a Resource (a song's MusicBrainz URL, say), newest first.
    /// [`NexusError::NotFound`] when Nexus has no such Resource.
    pub async fn resource_replies(
        &self,
        resource_id: &str,
        skip: u32,
        limit: u32,
    ) -> Result<Vec<PostView>, NexusError> {
        let resp = self
            .http
            .get(with_query(
                &self.url(&format!("/resource/{resource_id}/replies")),
                &[("skip", &skip.to_string()), ("limit", &limit.to_string())],
            ))
            .send()
            .await?;
        Self::json(resp).await
    }

    /// Live posts replying to one post (`author_id`'s `post_id`).
    pub async fn post_replies(
        &self,
        author_id: &str,
        post_id: &str,
        skip: u32,
        limit: u32,
    ) -> Result<Vec<PostView>, NexusError> {
        let resp = self
            .http
            .get(with_query(
                &self.url("/stream/posts"),
                &[
                    ("source", "post_replies"),
                    ("author_id", author_id),
                    ("post_id", post_id),
                    ("skip", &skip.to_string()),
                    ("limit", &limit.to_string()),
                ],
            ))
            .send()
            .await?;
        Self::json(resp).await
    }

    /// A page of public collections, newest first: everyone's, or those of the people `follower`
    /// follows. Up to [`STREAM_PAGE`], fewer also before the end; an empty page is the end.
    pub async fn collections(&self, follower: Option<&str>, skip: u32) -> Result<Vec<PostView>, NexusError> {
        let (skip, limit) = (skip.to_string(), STREAM_PAGE.to_string());
        let mut q = vec![
            ("kind", "collection"),
            ("sorting", "timeline"),
            ("skip", skip.as_str()),
            ("limit", limit.as_str()),
        ];
        match follower {
            Some(key) => q.extend([("source", "following"), ("observer_id", key)]),
            None => q.push(("source", "all")),
        }
        let resp = self
            .http
            .get(with_query(&self.url("/stream/posts"), &q))
            .send()
            .await?;
        Self::json(resp).await
    }

    /// Batch hydration by URI (1–100). Returns [`NexusError::RouteUnavailable`]
    /// until the `feat/stream-resources-by-ids` branch is deployed.
    pub async fn resources_by_uris(
        &self,
        uris: &[String],
        viewer_id: Option<&str>,
    ) -> Result<Vec<ResourceView>, NexusError> {
        if uris.is_empty() || uris.len() > 100 {
            return Err(NexusError::BadRequest("uris must hold 1–100 entries".into()));
        }
        let mut body = serde_json::json!({ "uris": uris });
        if let Some(v) = viewer_id {
            body["viewer_id"] = v.into();
        }
        let resp = self
            .http
            .post(self.url("/stream/resources/by_ids"))
            .json(&body)
            .send()
            .await?;
        Self::json(resp).await
    }
}

/// Append query pairs, percent-encoded (reqwest's `query` needs a feature the
/// workspace does not enable).
pub(crate) fn with_query(url: &str, pairs: &[(&str, &str)]) -> String {
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        s.append_pair(k, v);
    }
    let q = s.finish();
    if q.is_empty() {
        url.to_string()
    } else {
        format!("{url}?{q}")
    }
}

fn parse_retry_after(resp: &reqwest::Response) -> Option<Duration> {
    resp.headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
}

fn error_message(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
        .unwrap_or_else(|| body.chars().take(200).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_both_resource_keys() {
        let a: ResourceView = serde_json::from_str(r#"{"resource":{"id":"a","uri":"https://x/"},"tags":[{"label":"music","taggers":["u1","u2"],"taggers_count":2,"relationship":false},{"label":"video","taggers":["u2"],"taggers_count":1}]}"#).unwrap();
        let b: ResourceView = serde_json::from_str(
            r#"{"details":{"id":"a","uri":"https://x/","scheme":"https","indexed_at":1},"tags":[]}"#,
        )
        .unwrap();
        assert_eq!(a.resource.id, b.resource.id);
        assert_eq!(a.taggers_for("music").unwrap().taggers_count, 2);
        assert_eq!(a.distinct_taggers(), 2);
    }

    /// An avatar is read up to [`MAX_AVATAR_BYTES`]: a larger one is refused, whether it says its
    /// size or streams it.
    #[tokio::test]
    async fn an_avatar_is_read_up_to_its_cap() {
        use axum::body::Body;
        use axum::routing::get;
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let app = axum::Router::new()
            .route("/static/avatar/small", get(|| async { vec![7u8; 1000] }))
            .route(
                "/static/avatar/sized",
                get(|| async { vec![0u8; MAX_AVATAR_BYTES + 1] }),
            )
            .route(
                "/static/avatar/streamed",
                get(|| async {
                    Body::from_stream(futures_util::stream::iter(
                        (0..40).map(|_| Ok::<_, std::io::Error>(vec![0u8; 64 * 1024])),
                    ))
                }),
            );
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let c = NexusClient::new(&PmPubkyConfig {
            nexus_base: format!("http://127.0.0.1:{port}"),
            ..Default::default()
        })
        .unwrap();
        let (bytes, _) = c.avatar("small").await.unwrap();
        assert_eq!(bytes, vec![7u8; 1000]);
        for id in ["sized", "streamed"] {
            assert!(matches!(c.avatar(id).await, Err(NexusError::TooLarge(_))), "{id}");
        }
    }

    #[tokio::test]
    async fn ingest_maps_status_and_follows_no_redirect() {
        use axum::extract::Path;
        use axum::http::HeaderValue;
        use axum::routing::put;
        let other = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other_port = other.local_addr().unwrap().port();
        let other_hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let oh = other_hits.clone();
        let other_app = axum::Router::new().fallback(move || {
            let oh = oh.clone();
            async move {
                oh.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                StatusCode::OK
            }
        });
        tokio::spawn(async move { axum::serve(other, other_app).await.unwrap() });

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/v0/ingest/{user}",
            put(move |Path(user): Path<String>| async move {
                match user.as_str() {
                    "ok" => StatusCode::OK.into_response(),
                    "bad" => (StatusCode::BAD_REQUEST, "bad id").into_response(),
                    "blocked" => StatusCode::FORBIDDEN.into_response(),
                    "missing" => StatusCode::NOT_FOUND.into_response(),
                    "method" => StatusCode::METHOD_NOT_ALLOWED.into_response(),
                    "limited" => {
                        let mut r = StatusCode::TOO_MANY_REQUESTS.into_response();
                        r.headers_mut()
                            .insert("retry-after", HeaderValue::from_static("12"));
                        r
                    }
                    "redir" => {
                        let mut r = StatusCode::TEMPORARY_REDIRECT.into_response();
                        r.headers_mut().insert(
                            "location",
                            HeaderValue::from_str(&format!("http://127.0.0.1:{other_port}/elsewhere"))
                                .unwrap(),
                        );
                        r
                    }
                    _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                }
            }),
        );
        use axum::response::IntoResponse;
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let c = NexusClient::for_ingest(&PmPubkyConfig {
            nexus_base: format!("http://127.0.0.1:{port}"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        })
        .unwrap();
        assert!(c.ingest("ok").await.is_ok());
        assert!(matches!(
            c.ingest("bad").await,
            Err(NexusError::Status { status: 400, .. })
        ));
        assert!(matches!(
            c.ingest("blocked").await,
            Err(NexusError::Status { status: 403, .. })
        ));
        assert!(matches!(
            c.ingest("missing").await,
            Err(NexusError::RouteUnavailable)
        ));
        assert!(matches!(
            c.ingest("method").await,
            Err(NexusError::RouteUnavailable)
        ));
        assert!(matches!(
            c.ingest("limited").await,
            Err(NexusError::RateLimited(Some(d))) if d == Duration::from_secs(12)
        ));
        assert!(matches!(
            c.ingest("redir").await,
            Err(NexusError::Status { status: 307, .. })
        ));
        assert_eq!(other_hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn reach_set_reads_v1_route_and_caches_per_base_viewer() {
        use axum::{
            extract::{Path, Query},
            http::StatusCode,
            response::IntoResponse,
            routing::get,
            Json, Router,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = hits.clone();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let app = Router::new().route(
            "/v1/user/{id}/reach-set",
            get({
                let hits = hits_c;
                move |Path(id): Path<String>, Query(q): Query<HashMap<String, String>>| {
                    let hits = hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(q.get("depth").map(String::as_str), Some("2"));
                        if id == "missing_user" {
                            return (
                                StatusCode::NOT_FOUND,
                                Json(serde_json::json!({"error": "not found"})),
                            )
                                .into_response();
                        }
                        if id == "old_nexus" {
                            return (StatusCode::NOT_FOUND, "not found").into_response();
                        }
                        Json(serde_json::json!({
                            "authors": ["ana_key", "ben_key"],
                            "truncated": true
                        }))
                        .into_response()
                    }
                }
            }),
        );
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let c = NexusClient::new(&PmPubkyConfig {
            nexus_base: format!("http://127.0.0.1:{port}"),
            ..Default::default()
        })
        .unwrap();

        let rs = c.cached_reach_set("pubkyviewer1", 2).await.unwrap();
        assert_eq!(rs.authors, vec!["ana_key", "ben_key"]);
        assert!(rs.truncated);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Second cached call avoids a repeat HTTP request.
        let rs2 = c.cached_reach_set("viewer1", 2).await.unwrap();
        assert_eq!(rs2, rs);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // 404 JSON = NotFound; 404 non-JSON = RouteUnavailable; neither is cached as empty Ok.
        assert!(matches!(
            c.cached_reach_set("missing_user", 2).await,
            Err(NexusError::NotFound)
        ));
        assert!(matches!(
            c.cached_reach_set("old_nexus", 2).await,
            Err(NexusError::RouteUnavailable)
        ));
    }

    #[tokio::test]
    async fn oversized_json_answer_is_refused() {
        use axum::body::Body;
        use axum::routing::get;

        let chunk = vec![b' '; 64 * 1024];
        let count = MAX_JSON_BYTES / chunk.len() + 1;
        let mut sized = b"[]".to_vec();
        sized.resize(MAX_JSON_BYTES + 1, b' ');
        let app = axum::Router::new()
            .route(
                "/sized/v0/search/tags/by_prefix/a",
                get(move || async move { sized }),
            )
            .route(
                "/streamed/v0/search/tags/by_prefix/a",
                get(move || {
                    let chunk = chunk.clone();
                    async move {
                        let first = std::iter::once(Ok::<_, std::io::Error>(b"[]".to_vec()));
                        let rest = (0..count).map(move |_| Ok::<_, std::io::Error>(chunk.clone()));
                        Body::from_stream(futures_util::stream::iter(first.chain(rest)))
                    }
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        for prefix in ["sized", "streamed"] {
            let c = NexusClient::new(&PmPubkyConfig {
                nexus_base: format!("http://127.0.0.1:{port}/{prefix}"),
                ..Default::default()
            })
            .unwrap();
            let err = c.tags_by_prefix("a", 10).await.unwrap_err();
            assert!(
                matches!(err, NexusError::TooLarge(max) if max == MAX_JSON_BYTES),
                "{prefix}: {err}"
            );
        }
    }
}
