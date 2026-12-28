//! MusicBrainz web service client (ws/2), used to resolve service URLs,
//! ISRCs and fuzzy matches to recording MBIDs.
//!
//! Rules of the service that this client enforces: one request per second,
//! a User-Agent that names the application and a contact, and backoff on
//! 503/429. See <https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting>.

use crate::error::{LibraryError, Result};
use pm_model::{Isrc, Mbid, MusicEntity, MusicUri};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify};

/// The longest a 503's Retry-After holds every caller back.
const MAX_BACK_OFF: Duration = Duration::from_secs(60);

/// When the next request to a MusicBrainz host may go out.
struct Gate {
    next: Option<Instant>,
}

/// A host's gate, with what waits for it.
struct Host {
    gate: Arc<Mutex<Gate>>,
    /// The node's own callers waiting for a turn ([`take_turn`]); spare turns wait while any do.
    waiting: AtomicUsize,
    /// Told when `waiting` falls to 0.
    idle: Notify,
    /// One [`take_spare_turn`] caller at a time waits for the gate, so the node's own callers
    /// never queue behind more than one of them.
    spare: Arc<Mutex<()>>,
}

/// One gate per host (and port) for the whole process: MusicBrainz counts requests per IP, and
/// the node asks it from many places (identify, discovery, artist pages, new releases, the
/// proxy), each with its own client.
static GATES: LazyLock<std::sync::Mutex<HashMap<String, Arc<Host>>>> =
    LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// The right to send one request to a MusicBrainz host. Nobody else asks that host while it is
/// held, and the next turn starts no sooner than `min_interval` after this one started (later
/// after [`Turn::back_off`]).
pub struct Turn {
    gate: tokio::sync::OwnedMutexGuard<Gate>,
    min_interval: Duration,
    started: Instant,
    /// A spare turn's place ([`take_spare_turn`]), held until this turn ends.
    _spare: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Turn {
    /// MusicBrainz asked to slow down (503/429): nobody asks this host again before `wait`.
    pub fn back_off(&mut self, wait: Duration) {
        let wait = wait
            .max(self.min_interval)
            .min(MAX_BACK_OFF.max(self.min_interval));
        self.gate.next = Some(Instant::now() + wait);
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        // Spaced from the start of this request, not its answer: a slow answer must not halve
        // the rate (requests still go one at a time).
        let after = self.started + self.min_interval;
        if self.gate.next.is_none_or(|n| n < after) {
            self.gate.next = Some(after);
        }
    }
}

fn host_of(url: &str) -> Arc<Host> {
    let host = url::Url::parse(url)
        .ok()
        .map(|u| {
            format!(
                "{}:{}",
                u.host_str().unwrap_or_default(),
                u.port_or_known_default().unwrap_or(0)
            )
        })
        .unwrap_or_default();
    GATES
        .lock()
        .expect("musicbrainz gates")
        .entry(host)
        .or_insert_with(|| {
            Arc::new(Host {
                gate: Arc::new(Mutex::new(Gate { next: None })),
                waiting: AtomicUsize::new(0),
                idle: Notify::new(),
                spare: Arc::new(Mutex::new(())),
            })
        })
        .clone()
}

/// Waits out the gate's spacing and makes the turn.
async fn turn_at(
    gate: tokio::sync::OwnedMutexGuard<Gate>,
    min_interval: Duration,
    spare: Option<tokio::sync::OwnedMutexGuard<()>>,
) -> Turn {
    if let Some(next) = gate.next {
        let now = Instant::now();
        if next > now {
            tokio::time::sleep(next - now).await;
        }
    }
    Turn {
        gate,
        min_interval,
        started: Instant::now(),
        _spare: spare,
    }
}

/// Counts a [`take_turn`] caller as waiting until it has the gate (or gave up waiting).
struct Waiting<'a>(&'a Host);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        if self.0.waiting.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.idle.notify_waiters();
        }
    }
}

/// Wait for the turn to ask `url`'s host: one request at a time, `min_interval` apart, for
/// every caller in the process. Hold the turn until the answer is in. The node's own lookups
/// take this; they go before [`take_spare_turn`]'s callers.
pub async fn take_turn(url: &str, min_interval: Duration) -> Turn {
    let host = host_of(url);
    let gate = {
        host.waiting.fetch_add(1, Ordering::SeqCst);
        let _waiting = Waiting(&host);
        host.gate.clone().lock_owned().await
    };
    turn_at(gate, min_interval, None).await
}

/// [`take_turn`] for requests that are not the node's own (the MusicBrainz proxy's callers):
/// it waits while any [`take_turn`] caller waits for this host, and only one such request waits
/// for the gate at a time, so the node's own lookups are held up by one of them at most.
pub async fn take_spare_turn(url: &str, min_interval: Duration) -> Turn {
    let host = host_of(url);
    let spare = host.spare.clone().lock_owned().await;
    loop {
        // Nobody of the node's own waits: try for the gate (and step back if one came meanwhile)
        let idle = host.idle.notified();
        tokio::pin!(idle);
        idle.as_mut().enable();
        if host.waiting.load(Ordering::SeqCst) > 0 {
            idle.await;
            continue;
        }
        let gate = host.gate.clone().lock_owned().await;
        if host.waiting.load(Ordering::SeqCst) > 0 {
            drop(gate);
            continue;
        }
        return turn_at(gate, min_interval, Some(spare)).await;
    }
}

/// How long a 503/429 asks to wait: its Retry-After (seconds), else `fallback`.
pub fn retry_after(headers: &reqwest::header::HeaderMap, fallback: Duration) -> Duration {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
        .unwrap_or(fallback)
        .min(MAX_BACK_OFF)
}

/// The gap a background job leaves before its next MusicBrainz question. MusicBrainz counts the requests
/// of the whole address, so at one a second it can refuse every question once, and each is then
/// sent twice. After a refusal it waits between questions: twice the usual interval, and
/// twice as long again after each further refusal, up to ten intervals.
pub fn gap_after(gap: Duration, refused: bool, interval: Duration) -> Duration {
    if refused {
        (gap * 2).clamp(interval * 2, interval * 10)
    } else {
        gap
    }
}

pub const DEFAULT_BASE: &str = "https://musicbrainz.org/ws/2";

#[derive(Debug, Clone)]
pub struct MusicBrainzConfig {
    pub base_url: String,
    /// Contact address or URL for the User-Agent, required by MusicBrainz.
    pub contact: String,
    pub min_interval: Duration,
    pub timeout: Duration,
    /// The whole User-Agent, when it isn't made from `contact` ([`Self::for_app`]).
    agent: Option<String>,
}

impl MusicBrainzConfig {
    /// For the app without a node, which has no operator to give a contact: `user_agent` names the
    /// app, its version and the page that says how to reach its maintainer.
    pub fn for_app(user_agent: impl Into<String>) -> Self {
        Self {
            agent: Some(user_agent.into()),
            ..Self::new("")
        }
    }

    pub fn new(contact: impl Into<String>) -> Self {
        Self {
            base_url: DEFAULT_BASE.to_string(),
            contact: contact.into(),
            min_interval: Duration::from_millis(1000),
            timeout: Duration::from_secs(20),
            agent: None,
        }
    }

    pub fn user_agent(&self) -> String {
        if let Some(agent) = &self.agent {
            return agent.clone();
        }
        format!(
            "pubky-music-node/{} ({})",
            env!("CARGO_PKG_VERSION"),
            self.contact
        )
    }
}

#[derive(Clone)]
pub struct MusicBrainzClient {
    http: reqwest::Client,
    config: MusicBrainzConfig,
    /// How often MusicBrainz asked this client to slow down (503/429).
    refusals: Arc<AtomicUsize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RecordingInfo {
    pub mbid: Mbid,
    pub title: String,
    pub artists: Vec<(Option<Mbid>, String)>,
    pub isrcs: Vec<Isrc>,
    pub length_ms: Option<u64>,
    /// Releases this recording appears on: (release MBID, title).
    pub releases: Vec<(Mbid, String)>,
}

impl MusicBrainzClient {
    /// Refuses to start without a usable contact: MusicBrainz requires one
    /// and blocks agents that name a code host.
    pub fn new(config: MusicBrainzConfig) -> Result<Self> {
        let c = config.contact.trim().to_ascii_lowercase();
        let unusable = c.is_empty()
            || c == "unknown"
            || c.contains("github")
            || !(c.contains('@') || c.starts_with("http"));
        if config.agent.is_none() && unusable {
            return Err(LibraryError::MusicBrainz(
                "MusicBrainz needs a contact (email or URL, not a github link) in the User-Agent".into(),
            ));
        }
        let http = reqwest::Client::builder()
            .user_agent(config.user_agent())
            .timeout(config.timeout)
            .build()
            .map_err(|e| LibraryError::MusicBrainz(e.to_string()))?;
        Ok(Self {
            http,
            config,
            refusals: Arc::default(),
        })
    }

    /// How often MusicBrainz refused this client's requests as too many (503/429) so far. A
    /// background job leaves longer gaps when this grows.
    pub fn refusals(&self) -> usize {
        self.refusals.load(Ordering::Relaxed)
    }

    /// GET a ws/2 path with query pairs. `Ok(None)` on 404.
    async fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<Option<Value>> {
        let mut url = url::Url::parse(&format!(
            "{}/{}",
            self.config.base_url.trim_end_matches('/'),
            path.trim_start_matches('/')
        ))
        .map_err(|e| LibraryError::MusicBrainz(e.to_string()))?;
        {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in query {
                pairs.append_pair(k, v);
            }
            pairs.append_pair("fmt", "json");
        }
        let mut attempt = 0u32;
        loop {
            attempt += 1;
            let mut turn = take_turn(url.as_str(), self.config.min_interval).await;
            let resp = self.http.get(url.clone()).send().await.map_err(|e| {
                if e.is_timeout() {
                    LibraryError::MusicBrainz(e.to_string())
                } else {
                    LibraryError::MusicBrainzNetwork(e.to_string())
                }
            })?;
            let status = resp.status();
            if status == reqwest::StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if status == reqwest::StatusCode::SERVICE_UNAVAILABLE
                || status == reqwest::StatusCode::TOO_MANY_REQUESTS
            {
                self.refusals.fetch_add(1, Ordering::Relaxed);
                // Everyone in the process waits, not only this caller
                let wait = retry_after(resp.headers(), Duration::from_secs(2 * attempt as u64));
                turn.back_off(wait);
                if attempt >= 3 {
                    return Err(LibraryError::MusicBrainz(format!(
                        "{url}: {status} after {attempt} attempts"
                    )));
                }
                tracing::warn!(%url, %status, ?wait, "musicbrainz asked us to back off");
                drop(turn);
                continue;
            }
            if !status.is_success() {
                let body = crate::capped::text(resp, crate::capped::MAX_ERROR_BYTES)
                    .await
                    .unwrap_or_default();
                return Err(LibraryError::MusicBrainz(format!(
                    "{url}: {status}: {}",
                    body.chars().take(200).collect::<String>()
                )));
            }
            let v: Value = crate::capped::json(resp, crate::capped::MAX_JSON_BYTES)
                .await
                .map_err(LibraryError::MusicBrainz)?;
            return Ok(Some(v));
        }
    }

    pub async fn recording_by_mbid(&self, mbid: Mbid) -> Result<Option<RecordingInfo>> {
        let v = self
            .get(&format!("recording/{mbid}"), &[("inc", "artists+releases+isrcs")])
            .await?;
        v.map(|v| parse_recording(&v)).transpose()
    }

    /// Recordings carrying this ISRC (usually one, sometimes several).
    pub async fn recordings_by_isrc(&self, isrc: &Isrc) -> Result<Vec<Mbid>> {
        let v = self.get(&format!("isrc/{isrc}"), &[]).await?;
        Ok(v.map(|v| parse_isrc_recordings(&v)).unwrap_or_default())
    }

    /// Resolve an ISRC via the shared MusicBrainz gate (`isrc/{isrc}?inc=artists`) into the best
    /// recording MBID and its credited `(artist_mbid, artist_name)` pairs.
    pub async fn isrc_recording_and_artists(
        &self,
        isrc: &Isrc,
    ) -> Result<Option<(Mbid, Vec<(Mbid, String)>)>> {
        Ok(self.isrc_recordings_and_artists(isrc).await?.into_iter().next())
    }

    /// Every recording carrying the ISRC, in MusicBrainz's order, each with its credited artists.
    pub async fn isrc_recordings_and_artists(&self, isrc: &Isrc) -> Result<Vec<(Mbid, Vec<(Mbid, String)>)>> {
        let v = self.get(&format!("isrc/{isrc}"), &[("inc", "artists")]).await?;
        Ok(v.map(|v| parse_isrc_recordings_and_artists(&v))
            .unwrap_or_default())
    }

    /// Entities linked to a URL in MusicBrainz's URL relationships. Empty if
    /// MusicBrainz does not know the URL.
    pub async fn lookup_url(&self, service_url: &str) -> Result<Vec<(MusicEntity, Mbid)>> {
        let v = self
            .get(
                "url",
                &[
                    ("resource", service_url),
                    (
                        "inc",
                        "recording-rels+release-rels+artist-rels+release-group-rels",
                    ),
                ],
            )
            .await?;
        Ok(v.map(|v| parse_url_relations(&v)).unwrap_or_default())
    }

    /// Any ws/2 lookup or browse as JSON (paced and identified like every call);
    /// `Ok(None)` on 404.
    pub async fn get_json(&self, path: &str, query: &[(&str, &str)]) -> Result<Option<Value>> {
        self.get(path, query).await
    }

    /// Resolve a service link or ISRC URI to a canonical recording URI.
    pub async fn canonicalize(&self, uri: &MusicUri) -> Result<Option<MusicUri>> {
        match uri {
            u if u.is_canonical() => Ok(Some(u.clone())),
            MusicUri::Isrc { isrc } => {
                let ids = self.recordings_by_isrc(isrc).await?;
                Ok(ids.first().map(|m| MusicUri::Recording { mbid: *m }))
            }
            MusicUri::Service(link) => {
                let rels = self.lookup_url(&link.url).await?;
                Ok(rels.into_iter().next().map(|(entity, mbid)| match entity {
                    MusicEntity::Recording => MusicUri::Recording { mbid },
                    MusicEntity::Release => MusicUri::Release { mbid },
                    MusicEntity::ReleaseGroup => MusicUri::ReleaseGroup { mbid },
                    MusicEntity::Artist => MusicUri::Artist { mbid },
                }))
            }
            _ => Ok(None),
        }
    }
}

pub use crate::matching::lucene_escape;

fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn mbid_at(v: &Value, key: &str) -> Option<Mbid> {
    str_at(v, key).and_then(|s| Mbid::parse(s).ok())
}

pub fn parse_recording(v: &Value) -> Result<RecordingInfo> {
    let mbid = mbid_at(v, "id").ok_or_else(|| LibraryError::MusicBrainz("recording without id".into()))?;
    let title = str_at(v, "title").unwrap_or_default().to_string();
    let artists = v
        .get("artist-credit")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|c| {
                    let artist = c.get("artist")?;
                    Some((
                        mbid_at(artist, "id"),
                        str_at(c, "name").or_else(|| str_at(artist, "name"))?.to_string(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let isrcs = v
        .get("isrcs")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .filter_map(|s| Isrc::parse(s).ok())
                .collect()
        })
        .unwrap_or_default();
    let length_ms = v.get("length").and_then(Value::as_u64);
    let releases = v
        .get("releases")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|r| {
                    Some((
                        mbid_at(r, "id")?,
                        str_at(r, "title").unwrap_or_default().to_string(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(RecordingInfo {
        mbid,
        title,
        artists,
        isrcs,
        length_ms,
        releases,
    })
}

pub fn parse_isrc_recordings(v: &Value) -> Vec<Mbid> {
    v.get("recordings")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|r| mbid_at(r, "id")).collect())
        .unwrap_or_default()
}

pub fn parse_isrc_recordings_and_artists(v: &Value) -> Vec<(Mbid, Vec<(Mbid, String)>)> {
    let mut out = Vec::new();
    for rec in v
        .get("recordings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(rec_mbid) = mbid_at(rec, "id") else {
            continue;
        };
        let artists = rec
            .get("artist-credit")
            .and_then(Value::as_array)
            .map(|ac| {
                ac.iter()
                    .filter_map(|c| {
                        let aid = mbid_at(&c["artist"], "id")?;
                        let name = c["artist"]["name"]
                            .as_str()
                            .or_else(|| c["name"].as_str())
                            .unwrap_or_default()
                            .to_string();
                        Some((aid, name))
                    })
                    .collect()
            })
            .unwrap_or_default();
        out.push((rec_mbid, artists));
    }
    out
}

pub fn parse_url_relations(v: &Value) -> Vec<(MusicEntity, Mbid)> {
    let mut out = Vec::new();
    for rel in v.get("relations").and_then(Value::as_array).into_iter().flatten() {
        let target = str_at(rel, "target-type").unwrap_or_default();
        let (entity, key) = match target {
            "recording" => (MusicEntity::Recording, "recording"),
            "release" => (MusicEntity::Release, "release"),
            "release_group" | "release-group" => (MusicEntity::ReleaseGroup, "release_group"),
            "artist" => (MusicEntity::Artist, "artist"),
            _ => continue,
        };
        let obj = rel.get(key).or_else(|| rel.get("release-group"));
        if let Some(m) = obj.and_then(|o| mbid_at(o, "id")) {
            out.push((entity, m));
        }
    }
    // Recording links first: they are the most specific.
    out.sort_by_key(|(e, _)| match e {
        MusicEntity::Recording => 0,
        MusicEntity::Release => 1,
        MusicEntity::ReleaseGroup => 2,
        MusicEntity::Artist => 3,
    });
    out
}

/// A recording search hit with what MusicBrainz says about it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct RecordingHit {
    pub mbid: Mbid,
    pub score: u32,
    pub title: String,
    pub artist: String,
    /// The first release it is on, when MusicBrainz lists one.
    pub release: Option<String>,
    pub release_mbid: Option<Mbid>,
    pub length_ms: Option<u64>,
    /// What MusicBrainz says tells it apart from other recordings of the song ("live, 1986",
    /// "re-recording", "acoustic"), when it says something.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disambiguation: Option<String>,
    /// Every release MusicBrainz lists it on, so the caller can pick the one the file is from.
    #[serde(default)]
    pub releases: Vec<HitRelease>,
}

/// A release a search hit appears on.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HitRelease {
    pub title: String,
    pub mbid: Option<Mbid>,
    /// `Official`, `Bootleg`, `Promotion`… (empty when MusicBrainz doesn't say).
    pub status: String,
    /// The release group's primary and secondary types: `Album`, `Live`, `Compilation`…
    pub kinds: Vec<String>,
}

impl HitRelease {
    /// A bootleg, live recording, compilation, DJ mix or remix album: rarely what a file
    /// tagged with a studio album is from.
    pub fn is_secondary(&self) -> bool {
        self.status.eq_ignore_ascii_case("bootleg")
            || self.kinds.iter().any(|k| {
                ["live", "compilation", "dj-mix", "remix", "mixtape/street"]
                    .contains(&k.to_lowercase().as_str())
            })
    }
}

/// The two recording searches for a song (identify's candidate list): with the length (± 2 s)
/// when there is one, and without.
pub fn recording_hit_queries(
    artist: &str,
    title: &str,
    duration_ms: Option<u64>,
) -> (Option<String>, String) {
    let base = if artist.trim().is_empty() {
        format!("recording:\"{}\"", lucene_escape(title))
    } else {
        format!(
            "recording:\"{}\" AND artist:\"{}\"",
            lucene_escape(title),
            lucene_escape(artist)
        )
    };
    let narrow = duration_ms.map(|d| format!("{base} AND dur:[{} TO {}]", d.saturating_sub(2000), d + 2000));
    (narrow, base)
}

pub fn parse_search_hits(v: &Value) -> Vec<RecordingHit> {
    v.get("recordings")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|r| {
                    let artist = r
                        .get("artist-credit")
                        .and_then(Value::as_array)
                        .map(|c| {
                            c.iter()
                                .map(|x| {
                                    format!(
                                        "{}{}",
                                        str_at(x, "name").unwrap_or_default(),
                                        str_at(x, "joinphrase").unwrap_or_default()
                                    )
                                })
                                .collect::<String>()
                        })
                        .unwrap_or_default();
                    let all = r.get("releases").and_then(Value::as_array);
                    let release = all.and_then(|a| a.first());
                    let releases = all
                        .map(|a| {
                            a.iter()
                                .map(|x| {
                                    let rg = x.get("release-group");
                                    let mut kinds: Vec<String> = rg
                                        .and_then(|g| str_at(g, "primary-type"))
                                        .map(|k| vec![k.to_string()])
                                        .unwrap_or_default();
                                    kinds.extend(
                                        rg.and_then(|g| g.get("secondary-types"))
                                            .and_then(Value::as_array)
                                            .into_iter()
                                            .flatten()
                                            .filter_map(Value::as_str)
                                            .map(str::to_string),
                                    );
                                    HitRelease {
                                        title: str_at(x, "title").unwrap_or_default().to_string(),
                                        mbid: mbid_at(x, "id"),
                                        status: str_at(x, "status").unwrap_or_default().to_string(),
                                        kinds,
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(RecordingHit {
                        mbid: mbid_at(r, "id")?,
                        score: r.get("score").and_then(Value::as_u64).unwrap_or(0) as u32,
                        title: str_at(r, "title").unwrap_or_default().to_string(),
                        artist,
                        release: release.and_then(|x| str_at(x, "title")).map(str::to_string),
                        release_mbid: release.and_then(|x| mbid_at(x, "id")),
                        length_ms: r.get("length").and_then(Value::as_u64),
                        disambiguation: str_at(r, "disambiguation")
                            .filter(|d| !d.is_empty())
                            .map(str::to_string),
                        releases,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const MB: &str = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    const MB2: &str = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";

    #[test]
    fn search_hits_keep_every_release_with_its_kind() {
        let v = json!({"recordings": [{
            "id": MB, "score": 100, "title": "Death on Two Legs", "length": 223_000,
            "artist-credit": [{"name": "Queen"}],
            "releases": [
                {"id": MB2, "title": "Ultimate Houston 1977", "status": "Bootleg",
                 "release-group": {"primary-type": "Album", "secondary-types": ["Live"]}},
                {"id": MB, "title": "A Night at the Opera", "status": "Official",
                 "release-group": {"primary-type": "Album"}}
            ]
        }]});
        let h = &parse_search_hits(&v)[0];
        assert_eq!(h.release.as_deref(), Some("Ultimate Houston 1977"));
        assert_eq!(h.releases.len(), 2);
        assert_eq!(h.releases[0].kinds, ["Album", "Live"]);
        assert!(h.releases[0].is_secondary());
        assert_eq!(h.releases[1].status, "Official");
        assert!(!h.releases[1].is_secondary());
    }

    #[test]
    fn recording_mapping() {
        let v = json!({
            "id": MB, "title": "Get Lucky", "length": 369_000,
            "artist-credit": [{"name": "Daft Punk", "artist": {"id": MB2, "name": "Daft Punk"}}, {"name": "Pharrell Williams", "artist": {"id": "bad", "name": "Pharrell"}}],
            "isrcs": ["USQX91300108", "nope"],
            "releases": [{"id": MB2, "title": "Random Access Memories"}, {"id": "x", "title": "ignored"}]
        });
        let r = parse_recording(&v).unwrap();
        assert_eq!(r.mbid, Mbid::parse(MB).unwrap());
        assert_eq!(r.title, "Get Lucky");
        assert_eq!(r.length_ms, Some(369_000));
        assert_eq!(r.artists.len(), 2);
        assert_eq!(
            r.artists[0],
            (Some(Mbid::parse(MB2).unwrap()), "Daft Punk".into())
        );
        assert_eq!(r.artists[1], (None, "Pharrell Williams".into()));
        assert_eq!(r.isrcs, vec![Isrc::parse("USQX91300108").unwrap()]);
        assert_eq!(r.releases.len(), 1);
        assert!(parse_recording(&json!({"title": "no id"})).is_err());
    }

    #[test]
    fn isrc_and_url_mapping() {
        let v = json!({"isrc": "USQX91300108", "recordings": [{"id": MB}, {"id": "junk"}]});
        assert_eq!(parse_isrc_recordings(&v), vec![Mbid::parse(MB).unwrap()]);

        let v = json!({"resource": "https://open.spotify.com/track/x", "relations": [
            {"target-type": "artist", "artist": {"id": MB2}},
            {"target-type": "recording", "recording": {"id": MB}},
            {"target-type": "release_group", "release_group": {"id": MB2}}
        ]});
        let rels = parse_url_relations(&v);
        assert_eq!(rels[0], (MusicEntity::Recording, Mbid::parse(MB).unwrap()));
        assert_eq!(rels[1], (MusicEntity::ReleaseGroup, Mbid::parse(MB2).unwrap()));
        assert_eq!(rels[2], (MusicEntity::Artist, Mbid::parse(MB2).unwrap()));
    }

    /// Two clients (as the node's call sites are) still ask one at a time, a second apart, and a
    /// 503 holds back both.
    #[tokio::test]
    async fn every_client_shares_one_gate_per_host_and_a_503_holds_back_all() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let log: Arc<std::sync::Mutex<Vec<Instant>>> = Arc::default();
        let busy = Arc::new(AtomicUsize::new(0));
        let overlapped = Arc::new(AtomicUsize::new(0));
        let served = Arc::new(AtomicUsize::new(0));
        {
            let (log, busy, overlapped, served) =
                (log.clone(), busy.clone(), overlapped.clone(), served.clone());
            tokio::spawn(async move {
                loop {
                    let (mut sock, _) = listener.accept().await.unwrap();
                    let (log, busy, overlapped, served) =
                        (log.clone(), busy.clone(), overlapped.clone(), served.clone());
                    tokio::spawn(async move {
                        use tokio::io::{AsyncReadExt, AsyncWriteExt};
                        let mut buf = [0u8; 2048];
                        let _ = sock.read(&mut buf).await;
                        if busy.fetch_add(1, Ordering::SeqCst) > 0 {
                            overlapped.fetch_add(1, Ordering::SeqCst);
                        }
                        log.lock().unwrap().push(Instant::now());
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        let n = served.fetch_add(1, Ordering::SeqCst);
                        let reply = if n == 0 {
                            "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                        } else {
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string()
                        };
                        busy.fetch_sub(1, Ordering::SeqCst);
                        let _ = sock.write_all(reply.as_bytes()).await;
                    });
                }
            });
        }
        let client = || {
            let mut c = MusicBrainzConfig::new("tests@example.org");
            c.base_url = format!("http://{addr}/ws/2");
            c.min_interval = Duration::from_millis(300);
            MusicBrainzClient::new(c).unwrap()
        };
        let (a, b) = (client(), client());
        let started = Instant::now();
        let (x, y, z) = tokio::join!(
            a.get_json("recording/x", &[]),
            b.get_json("recording/y", &[]),
            b.get_json("recording/z", &[])
        );
        assert!(x.is_ok() && y.is_ok() && z.is_ok(), "{x:?} {y:?} {z:?}");
        assert_eq!(overlapped.load(Ordering::SeqCst), 0, "requests ran in parallel");
        let at = log.lock().unwrap().clone();
        assert_eq!(at.len(), 4, "one 503, then three answers");
        // The first answer was a 503 asking for 2 s: nobody asked before it was over, and then a
        // turn every 300 ms. All counted from the first request: it was sent before it arrived and
        // answered 50 ms after, so an arrival noted late on a busy machine only adds to these
        for (n, after) in [(1, 2_050), (2, 2_350), (3, 2_650)] {
            assert!(
                at[n] - at[0] >= Duration::from_millis(after),
                "request {n}: {:?}",
                at[n] - at[0]
            );
        }
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn turns_are_spaced_from_their_start_and_a_long_interval_does_not_panic() {
        let url = "http://gate-spacing.invalid:1/ws/2/x";
        let first = take_turn(url, Duration::from_millis(400)).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(first);
        let t = Instant::now();
        let mut second = take_turn(url, Duration::from_millis(400)).await;
        assert!(
            t.elapsed() < Duration::from_millis(250),
            "the gap counts from the start of the last request: {:?}",
            t.elapsed()
        );
        second.min_interval = Duration::from_secs(90);
        second.back_off(Duration::from_secs(1));
    }

    #[test]
    fn lucene_escaping_and_user_agent() {
        assert_eq!(
            lucene_escape("AC/DC (Live) \"x\""),
            "AC\\/DC \\(Live\\) \\\"x\\\""
        );
        let c = MusicBrainzConfig::new("dev@example.org");
        assert!(c.user_agent().starts_with("pubky-music-node/"));
        assert!(c.user_agent().ends_with("(dev@example.org)"));
    }

    /// Live check against musicbrainz.org; runs only with PM_LIVE_TESTS=1.
    #[tokio::test]
    async fn live_recording_lookup() {
        if std::env::var("PM_LIVE_TESTS").as_deref() != Ok("1") {
            eprintln!("skipping live MusicBrainz test (set PM_LIVE_TESTS=1)");
            return;
        }
        let client = MusicBrainzClient::new(MusicBrainzConfig::new(
            "pubky-music-node tests, claude@riginode.xyz",
        ))
        .unwrap();
        // Daft Punk feat. Pharrell Williams – "Get Lucky" (album version).
        let mbid = Mbid::parse(LIVE_GET_LUCKY_MBID).unwrap();
        let r = client
            .recording_by_mbid(mbid)
            .await
            .unwrap()
            .expect("recording exists");
        assert_eq!(r.mbid, mbid);
        assert!(
            r.title.to_lowercase().contains("get lucky"),
            "title was {}",
            r.title
        );
        assert!(r.artists.iter().any(|(_, n)| n.contains("Daft Punk")));
        assert!(client
            .recording_by_mbid(Mbid::parse("ffffffff-ffff-4fff-8fff-ffffffffffff").unwrap())
            .await
            .unwrap()
            .is_none());
    }

    const LIVE_GET_LUCKY_MBID: &str = "833f00e1-781f-4edd-90e4-e52712618862";

    /// Spare turns (the proxy's callers) go after the node's own: with five of them queued, a
    /// lookup of the node's own waits for one at most, and the spare ones still get their turns.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn spare_turns_wait_for_the_nodes_own() {
        let url = "http://spare-turns.invalid:1/ws/2/x";
        let gap = Duration::from_millis(100);
        let order: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let first = take_turn(url, gap).await;
        let spares: Vec<_> = (0..5)
            .map(|i| {
                let order = order.clone();
                tokio::spawn(async move {
                    let _t = take_spare_turn(url, gap).await;
                    order.lock().unwrap().push(format!("spare{i}"));
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let own = {
            let order = order.clone();
            tokio::spawn(async move {
                let t = Instant::now();
                let _t = take_turn(url, gap).await;
                order.lock().unwrap().push("own".into());
                t.elapsed()
            })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(first);
        let waited = own.await.unwrap();
        assert!(
            waited < Duration::from_millis(350),
            "the node's own waited {waited:?}"
        );
        for h in spares {
            tokio::time::timeout(Duration::from_secs(3), h)
                .await
                .unwrap()
                .unwrap();
        }
        let order = order.lock().unwrap().clone();
        let own_at = order.iter().position(|o| o == "own").unwrap();
        assert!(
            own_at <= 1,
            "the node's own went first, or after one spare: {order:?}"
        );
        assert_eq!(order.len(), 6, "every spare turn came: {order:?}");
    }

    #[tokio::test]
    async fn oversized_json_answer_is_refused() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    let req = String::from_utf8_lossy(&buf);
                    if req.contains("/sized") {
                        let len = crate::capped::MAX_JSON_BYTES + 1;
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n{{"
                        );
                        if sock.write_all(head.as_bytes()).await.is_err() {
                            return;
                        }
                        // Pad valid JSON so an unbounded reader actually succeeds.
                        let _ = sock.write_all(br#""id":"x"}"#).await;
                        let pad = vec![b' '; 64 * 1024];
                        let mut sent = 10usize;
                        while sent < len {
                            let n = (len - sent).min(pad.len());
                            if sock.write_all(&pad[..n]).await.is_err() {
                                return;
                            }
                            sent += n;
                        }
                    } else {
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(head.as_bytes()).await;
                        let init = br#"{"id":"x"}"#;
                        let init_hdr = format!("{:x}\r\n", init.len());
                        if sock.write_all(init_hdr.as_bytes()).await.is_err()
                            || sock.write_all(init).await.is_err()
                            || sock.write_all(b"\r\n").await.is_err()
                        {
                            return;
                        }
                        let chunk = vec![b' '; 64 * 1024];
                        let chunk_hdr = format!("{:x}\r\n", chunk.len());
                        let count = crate::capped::MAX_JSON_BYTES / chunk.len() + 2;
                        for _ in 0..count {
                            if sock.write_all(chunk_hdr.as_bytes()).await.is_err()
                                || sock.write_all(&chunk).await.is_err()
                                || sock.write_all(b"\r\n").await.is_err()
                            {
                                return;
                            }
                        }
                        let _ = sock.write_all(b"0\r\n\r\n").await;
                    }
                });
            }
        });

        let mut cfg = MusicBrainzConfig::new("tests@example.org");
        cfg.base_url = format!("http://{addr}/ws/2");
        cfg.min_interval = Duration::ZERO;
        let client = MusicBrainzClient::new(cfg).unwrap();
        let needle = format!("over {} bytes", crate::capped::MAX_JSON_BYTES);

        for path in ["recording/sized", "recording/streamed"] {
            let err = client.get_json(path, &[]).await.unwrap_err();
            assert!(err.to_string().contains(&needle), "{path}: {err}");
        }
    }
}
