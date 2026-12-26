//! Read and write the music posts on homeservers through the `pubky` SDK
//! (0.16.2). The node writes the user's own posts with their session (to
//! the private folder by default) and reads anyone's public posts without
//! one. Private posts are listed and read only with the owner's session.
//!
//! Sign-in is Pubky Ring's `pubkyauth` flow (M9) and lives outside this crate;
//! here a session is either handed in or restored from an exported grant
//! secret with [`NodeHomeserver::restore_session`].
//!
//! API notes against 0.16.2 (the skill notes describe 0.12): `signin` takes a
//! `ClientId`, `signup` returns `()`, `restore_session(&str)` accepts both
//! grant and legacy cookie secrets, `PublicStorage::list` needs a trailing
//! `/` and returns `PubkyResource { owner, path }` entries, `get_json` is
//! behind the `json` feature.

use crate::config::Network;
use crate::public_reads::PublicReads;
use crate::schemas::{Bookmark, MusicPost, Visibility};
use pubky::Pubky;
pub use pubky::PubkySession;
/// A Pubky key (a person's or a homeserver's), for callers that don't depend on `pubky` themselves.
pub use pubky::PublicKey;
use serde::Serialize;

/// The homeserver answers 404 for a directory nobody has written to yet.
pub fn is_not_found(e: &pubky::Error) -> bool {
    matches!(
        e,
        pubky::Error::Request(pubky::errors::RequestError::Server { status, .. })
            if *status == reqwest::StatusCode::NOT_FOUND
    )
}

/// The homeserver answers 507 when the person's storage is full (their quota is used up).
pub fn is_full(e: &HomeserverError) -> bool {
    matches!(
        e,
        HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server { status, .. }))
            if *status == reqwest::StatusCode::INSUFFICIENT_STORAGE
    )
}

/// The homeserver refused a write for good: a 4xx other than a timeout, too many requests or a
/// session it no longer takes (`413` too large, `403` not allowed). Trying the same write again
/// gets the same answer.
pub fn refused_for_good(e: &HomeserverError) -> bool {
    matches!(
        e,
        HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server { status, .. }))
            if status.is_client_error()
                && *status != reqwest::StatusCode::REQUEST_TIMEOUT
                && *status != reqwest::StatusCode::TOO_MANY_REQUESTS
                && *status != reqwest::StatusCode::UNAUTHORIZED
    )
}

#[derive(Debug, thiserror::Error)]
pub enum HomeserverError {
    #[error(transparent)]
    Pubky(#[from] pubky::Error),
    #[error("invalid public key: {0}")]
    Key(String),
    #[error("transport: {0}")]
    Transport(String),
    #[error("object at {path} is invalid: {source}")]
    Schema {
        path: String,
        source: crate::schemas::SchemaError,
    },
    #[error("reading private objects needs the owner's session")]
    NeedsSession,
    #[error("the homeserver's answer is over {max} bytes")]
    TooLarge { max: usize },
    #[error("the homeserver took too long to answer")]
    Timeout,
    #[error("the listing of {dir} did not end within its limits")]
    Cut { dir: String },
}

impl HomeserverError {
    /// The server or the network may answer the same request later: a transport failure or a
    /// 5xx answer.
    pub fn is_transient(&self) -> bool {
        match self {
            HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Transport(_))) => true,
            _ => self.is_server_error(),
        }
    }

    /// The server answered "not now": 408 (request timeout) or 429 (too many requests).
    pub fn is_not_now(&self) -> bool {
        matches!(
            self,
            HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server { status, .. }))
                if *status == reqwest::StatusCode::REQUEST_TIMEOUT
                    || *status == reqwest::StatusCode::TOO_MANY_REQUESTS
        )
    }

    /// The server answered 5xx.
    pub fn is_server_error(&self) -> bool {
        matches!(
            self,
            HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server { status, .. }))
                if status.is_server_error()
        )
    }

    /// The homeserver has nothing at that path (404): a delete of it is done already.
    pub fn is_not_found(&self) -> bool {
        matches!(self, HomeserverError::Pubky(e) if is_not_found(e))
    }

    /// The homeserver refused access (401): no session or expired session.
    pub fn is_unauthorized(&self) -> bool {
        matches!(
            self,
            HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server { status, .. }))
                if *status == reqwest::StatusCode::UNAUTHORIZED
        )
    }

    /// The homeserver refused access (403): an older session lacks permission for this path.
    pub fn is_forbidden(&self) -> bool {
        matches!(
            self,
            HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server { status, .. }))
                if *status == reqwest::StatusCode::FORBIDDEN
        )
    }
}

/// Reads in flight at once during a sync.
pub const FETCH_AT_ONCE: usize = 8;

/// The most of one object read into memory: a post, a bookmark, a profile, a playlist (social v1
/// caps a post at 512 KiB). Someone else's homeserver can answer anything, and a sync reads
/// [`FETCH_AT_ONCE`] of them at a time.
pub const OBJECT_MAX: usize = 1024 * 1024;

/// The most of a private file read whole into memory by [`NodeHomeserver::download_private`];
/// music files go to disk as they arrive with [`NodeHomeserver::download_private_to`].
pub const FILE_MAX: usize = 1024 * 1024 * 1024;

/// How long reading one object (or one page of a listing) may take, request and body. The Pubky
/// client has no request timeout of its own, and a client-wide one would also cut the long music
/// uploads and downloads, so each object read has its own.
pub const OBJECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// How long a file download may go without receiving a byte: a download takes as long as it
/// takes (it may be paced to a rate), but a homeserver that stops sending is given up on.
pub const STALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// A response's body, refused unread when it says it is over `max` bytes and given up as soon
/// as more than `max` arrive (a body need not say its length), or when nothing arrives for
/// `stall` ([`STALL_TIMEOUT`]).
pub(crate) async fn read_capped(
    mut resp: reqwest::Response,
    max: usize,
    stall: std::time::Duration,
) -> Result<Vec<u8>, HomeserverError> {
    if resp.content_length().is_some_and(|n| n > max as u64) {
        return Err(HomeserverError::TooLarge { max });
    }
    let mut out = Vec::new();
    while let Some(chunk) = within(stall, async {
        resp.chunk()
            .await
            .map_err(|e| HomeserverError::Transport(e.to_string()))
    })
    .await?
    {
        if out.len() + chunk.len() > max {
            return Err(HomeserverError::TooLarge { max });
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// `read` within `limit`, else [`HomeserverError::Timeout`].
async fn within<T>(
    limit: std::time::Duration,
    read: impl std::future::Future<Output = Result<T, HomeserverError>>,
) -> Result<T, HomeserverError> {
    tokio::time::timeout(limit, read)
        .await
        .unwrap_or(Err(HomeserverError::Timeout))
}

/// A tag read from a homeserver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteTag {
    pub path: String,
    pub id: String,
    pub uri: String,
    pub label: String,
    pub created_at: i64,
}

/// What [`NodeHomeserver::read_music_tags_in`] found.
/// Whether an own post currently has a public copy on the caller's homeserver.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicPostState {
    Yes,
    No,
    Unknown,
}

impl PublicPostState {
    /// Decide from a directory listing result (`None` when the listing failed/timed out).
    pub fn from_listing_result<E>(res: Result<(&[String], bool), E>) -> Self {
        match res {
            Ok((entries, _)) if !entries.is_empty() => Self::Yes,
            Ok((_, true)) => Self::No,
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RemoteTags {
    pub tags: Vec<RemoteTag>,
    /// Ids of social v1 tags that are not music or posts (another app's): skip them next time.
    pub not_music: Vec<String>,
    /// Tags on public post URIs not currently in `known_posts`: `(tag_id, post_uri)`.
    pub skipped_posts: Vec<(String, String)>,
    /// All tag ids currently listed in `/pub/social/v1/tags/` on the homeserver.
    pub v1_listed_ids: std::collections::HashSet<String>,
    /// True when at least one tag file failed to read so healthy tags were kept partially (s L2).
    pub incomplete: bool,
    /// First file-read error encountered when `incomplete` is true.
    pub first_error: Option<String>,
}

/// Default page size for listings; the homeserver may cap it.
pub const LIST_LIMIT: u16 = 100;

/// How far a listing goes. A page is one LIST request of [`LIST_LIMIT`] entries; the bounds
/// hold whatever the homeserver answers, so a listing of someone else's homeserver ends in
/// bounded time and memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListBounds {
    /// At most this many entries are kept; the rest of the directory is left unlisted.
    pub max_entries: usize,
    /// At most this many pages are asked for.
    pub max_pages: usize,
    /// For the whole listing, every page together (each page also has [`OBJECT_TIMEOUT`]).
    pub deadline: std::time::Duration,
    /// Newest first: a cut listing of timestamp-id paths then keeps the newest entries.
    pub newest_first: bool,
    /// The listing must end within the bounds: a cut one is [`HomeserverError::Cut`] (a sync
    /// must never take a partial listing for the whole; it would read the rest as deleted).
    pub whole: bool,
    /// At most this long, one entry as listed (its cursor: the pubky URL holding its path). The
    /// listing stops, cut, at a longer one.
    pub max_entry_bytes: usize,
    /// At most this many bytes of entries (their cursors) in the whole listing; past it the
    /// listing stops, cut, like one past [`ListBounds::max_entries`]. When this is bounded the node
    /// sends each LIST itself and reads its body to at most this, and to at most
    /// `LIST_LIMIT × (max_entry_bytes + 128)`, before parsing it (the SDK reads a page whole); a
    /// bigger page is [`HomeserverError::TooLarge`]. A legacy cookie session's private listings
    /// still go through the SDK.
    pub max_bytes: usize,
}

impl ListBounds {
    /// Another person's homeserver, read for a shared view: their newest posts (every version
    /// of a post lies under its id, so 2,000 entries hold well over the 1,000 posts a view
    /// reads), 25 pages, 20 s. A cut listing is still a listing, of the newest.
    pub const SHARED: Self = Self {
        max_entries: 2_000,
        max_pages: 25,
        deadline: std::time::Duration::from_secs(20),
        newest_first: true,
        whole: false,
        max_entry_bytes: usize::MAX,
        max_bytes: usize::MAX,
    };
    /// The owner's own homeserver: complete, but finite (200,000 entries, 2,000 pages, 10 min).
    /// A listing that reaches a limit is an error, never a partial listing taken as complete.
    pub const OWNER: Self = Self {
        max_entries: 200_000,
        max_pages: 2_000,
        deadline: std::time::Duration::from_secs(600),
        newest_first: false,
        whole: true,
        max_entry_bytes: usize::MAX,
        max_bytes: usize::MAX,
    };
}

/// What a bounded listing found: `complete` when the directory ended within the bounds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listing<T = String> {
    pub entries: Vec<T>,
    pub complete: bool,
}

/// One page of a listing: each entry with the cursor that continues after it (the entry's
/// pubky URL).
pub(crate) type Page<T> = Vec<(T, String)>;

/// Each path's size from `stat`, [`FETCH_AT_ONCE`] at a time and in order, each read given at
/// most `limit`: a size that isn't read in time is `None`, never a listing that hangs.
pub(crate) async fn sizes_within<F, Fut>(
    paths: Vec<String>,
    limit: std::time::Duration,
    stat: F,
) -> Vec<RemoteFile>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Option<u64>>,
{
    use futures_util::StreamExt;
    let stat = &stat;
    futures_util::stream::iter(paths)
        .map(|path| async move {
            let size = tokio::time::timeout(limit, stat(path.clone()))
                .await
                .ok()
                .flatten();
            RemoteFile { path, size }
        })
        .buffered(FETCH_AT_ONCE)
        .collect()
        .await
}

/// A listing within `bounds`, page by page from `page(cursor)`, which answers `Ok(None)` for a
/// directory that isn't there (it lists as empty). The listing stops, incomplete, at the entry
/// cap (entries past it are dropped, from the page that crosses it too), the byte caps (the page
/// with an entry past them is dropped whole), the page cap, the deadline, or a cursor that
/// doesn't move on (one seen before); with `bounds.whole` that is
/// [`HomeserverError::Cut`] instead. A page shorter than [`LIST_LIMIT`] is the end only when its
/// cursor moved on: a short page that ends on a cursor seen before is a homeserver going round,
/// not a whole listing.
pub(crate) async fn list_within<T, F, Fut>(
    bounds: ListBounds,
    dir: &str,
    mut page: F,
) -> Result<Listing<T>, HomeserverError>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: std::future::Future<Output = Result<Option<Page<T>>, HomeserverError>>,
{
    let started = std::time::Instant::now();
    let mut entries = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen = std::collections::HashSet::new();
    let mut complete = false;
    let mut answered = false;
    let mut bytes = 0usize;
    for _ in 0..bounds.max_pages {
        let left = bounds.deadline.saturating_sub(started.elapsed());
        let Ok(got) = tokio::time::timeout(left, page(cursor.clone())).await else {
            // Not one page in time: the homeserver didn't answer, which is not an empty one
            if !answered {
                return Err(HomeserverError::Timeout);
            }
            break;
        };
        answered = true;
        let Some(got) = got? else {
            complete = true;
            break;
        };
        // Long paths count as well as many entries: past a byte cap the listing is cut there
        let over = got.iter().any(|(_, c)| {
            bytes = bytes.saturating_add(c.len());
            c.len() > bounds.max_entry_bytes || bytes > bounds.max_bytes
        });
        if over {
            break;
        }
        let n = got.len();
        let next = got.last().map(|(_, c)| c.clone());
        let moved_on = next.as_ref().is_none_or(|c| !seen.contains(c));
        entries.extend(got.into_iter().map(|(e, _)| e));
        if entries.len() > bounds.max_entries {
            entries.truncate(bounds.max_entries);
            break;
        }
        if n < LIST_LIMIT as usize {
            complete = moved_on;
            break;
        }
        if entries.len() == bounds.max_entries {
            break;
        }
        match next {
            Some(c) if seen.insert(c.clone()) => cursor = Some(c),
            _ => break,
        }
    }
    if bounds.whole && !complete {
        return Err(HomeserverError::Cut { dir: dir.to_string() });
    }
    Ok(Listing { entries, complete })
}

/// Room for a LIST line beyond its entry's cursor: a line may be the entry's transport URL
/// (`https://_pubky.<key>/…`) instead of its pubky URL. A page of [`LIST_LIMIT`] entries within
/// [`ListBounds::max_entry_bytes`] fits in `LIST_LIMIT × (max_entry_bytes + this)` bytes.
const LIST_LINE_SLACK: usize = 128;

/// How long before its expiry a grant's bearer is refreshed, as the SDK does when it attaches it
/// to a request of its own (`REFRESH_SLACK_SECS`, five minutes).
const GRANT_REFRESH_SLACK_SECS: u64 = 300;

/// The bearer a grant session's own requests carry: refreshed first when it is about to expire.
async fn grant_bearer(session: &PubkySession) -> Result<String, HomeserverError> {
    let grant = session.as_grant().ok_or(HomeserverError::NeedsSession)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let expires = grant.session_info().await.token_expires_at;
    if expires.saturating_sub(GRANT_REFRESH_SLACK_SECS) <= now {
        grant.refresh_if_needed().await?;
    }
    Ok(grant.current_bearer().await)
}

/// One LIST page's URL, as the SDK's `ListBuilder` builds it: the folder's transport URL with
/// `reverse`, `shallow`, `limit` and `cursor`, in that order.
fn list_url(
    owner: PublicKey,
    dir: &str,
    shallow: bool,
    newest_first: bool,
    cursor: Option<&str>,
) -> Result<reqwest::Url, HomeserverError> {
    if !dir.ends_with('/') {
        return Err(HomeserverError::Transport(format!(
            "a listing is of a folder, ending with /: {dir}"
        )));
    }
    let mut url = pubky::PubkyResource::new(owner, dir)?.to_transport_url()?;
    {
        let mut q = url.query_pairs_mut();
        if newest_first {
            q.append_key_only("reverse");
        }
        if shallow {
            q.append_key_only("shallow");
        }
        q.append_pair("limit", &LIST_LIMIT.to_string());
        if let Some(c) = cursor {
            q.append_pair("cursor", c);
        }
    }
    Ok(url)
}

/// One LIST page from `request` (credential attached), its body read to at most `max` bytes
/// before anything is parsed ([`read_capped`]): a homeserver can't make the node hold a bigger
/// page. `None` for a folder that isn't there (404), as through the SDK; another status is the
/// SDK's server error.
async fn list_page_within(
    request: reqwest::RequestBuilder,
    max: usize,
) -> Result<Option<Page<String>>, HomeserverError> {
    let resp = request.send().await.map_err(pubky::Error::from)?;
    list_page_of(resp, max).await
}

/// [`list_page_within`] for an answer already in.
async fn list_page_of(resp: reqwest::Response, max: usize) -> Result<Option<Page<String>>, HomeserverError> {
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        let message = status.canonical_reason().unwrap_or("Unknown Error").to_string();
        return Err(pubky::Error::from(pubky::errors::RequestError::Server { status, message }).into());
    }
    let body = read_capped(resp, max, STALL_TIMEOUT).await?;
    parse_list_page(&body).map(Some)
}

/// A LIST body as the SDK's `ListBuilder::send` reads it: each non-blank line a transport URL
/// (`http(s)://…`) or a pubky URL; each entry with the cursor that continues after it.
fn parse_list_page(body: &[u8]) -> Result<Page<String>, HomeserverError> {
    let mut page = Vec::new();
    for line in String::from_utf8_lossy(body).lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let entry: pubky::PubkyResource = if line.starts_with("http://") || line.starts_with("https://") {
            let url = reqwest::Url::parse(line)
                .map_err(|e| HomeserverError::Transport(format!("a listing line is no URL: {e}")))?;
            pubky::PubkyResource::from_transport_url(&url)?
        } else {
            line.parse()?
        };
        page.push((entry.path.to_string(), entry.to_pubky_url()));
    }
    Ok(page)
}

/// An answer that isn't a success, as the SDK's error for it (a 404 is [`is_not_found`]).
fn server_status(resp: reqwest::Response) -> Result<reqwest::Response, HomeserverError> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let message = status.canonical_reason().unwrap_or("Unknown Error").to_string();
    Err(pubky::Error::from(pubky::errors::RequestError::Server { status, message }).into())
}

/// Why a write stopped: the caller's session was replaced by another sign-in meanwhile.
pub const REPLACED: &str = "another sign-in replaced this session";

#[derive(Clone)]
pub struct NodeHomeserver {
    pubky: Pubky,
    /// Which network the client is on: on a local testnet a homeserver record naming the
    /// client's own machine is what the homeserver is; on the public network it isn't.
    network: Network,
    /// The relay inbox Ring sign-ins go through; `None`: pubky's public relay. Tests that run
    /// against a real homeserver bring a local relay, so a slow public relay can't fail them.
    auth_relay: Option<url::Url>,
    /// On the public network, reads of other people's public data go through these clients:
    /// no redirect followed, no local address reached ([`crate::public_reads`]).
    public: Option<PublicReads>,
    /// The node's signed-in owner: their own public data is read through the SDK, also by
    /// calls that pass no session (sync, comments, tag moves). Clones share it.
    owner: std::sync::Arc<std::sync::RwLock<Option<PublicKey>>>,
    /// Tells Nexus about people who write something public; none unless a program gives it one.
    /// Clones share it.
    nexus_notice: std::sync::Arc<std::sync::RwLock<Option<crate::NexusNotice>>>,
}

/// Pubky clients built in this process: each one starts its own DHT node and keeps its own
/// homeserver cache, so a node builds one and shares it (STEWARD-FIX-pubky-signin-speed.md).
static CLIENTS_BUILT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// How many Pubky clients this process has built (tests check it stays at one).
pub fn clients_built() -> usize {
    CLIENTS_BUILT.load(std::sync::atomic::Ordering::Relaxed)
}

impl NodeHomeserver {
    /// A new Pubky client. A node builds one for its lifetime and clones it: clones share the
    /// connection pool, the DHT node and the homeserver cache.
    pub fn new(network: Network) -> Result<Self, HomeserverError> {
        CLIENTS_BUILT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let pubky = match network {
            Network::Mainnet => Pubky::new()?,
            Network::Testnet => Pubky::testnet()?,
        };
        Ok(Self::from_pubky_on(pubky, network))
    }

    /// Wrap a client the caller configured (timeouts, testnet host), on the public network.
    pub fn from_pubky(pubky: Pubky) -> Self {
        Self::from_pubky_on(pubky, Network::Mainnet)
    }

    /// Wrap a client the caller configured, saying which network it is on.
    pub fn from_pubky_on(pubky: Pubky, network: Network) -> Self {
        let public = (network == Network::Mainnet).then(|| PublicReads::new(pubky.client().pkarr()));
        Self {
            pubky,
            network,
            auth_relay: None,
            public,
            owner: Default::default(),
            nexus_notice: Default::default(),
        }
    }

    /// Tell Nexus about people whose public writes go through this client, or stop to.
    pub fn set_nexus_notice(&self, notice: Option<crate::NexusNotice>) {
        *self.nexus_notice.write().expect("nexus notice lock") = notice;
    }

    pub fn nexus_notice(&self) -> Option<crate::NexusNotice> {
        self.nexus_notice.read().expect("nexus notice lock").clone()
    }

    /// The node's signed-in owner (`None` after sign-out): reads of their own public data keep
    /// the SDK's path, as with their session.
    pub fn set_owner(&self, owner: Option<PublicKey>) {
        *self.owner.write().expect("owner lock") = owner;
    }

    /// Let reads of other people's data from `homeserver` (z32) reach local addresses: the
    /// node's bundled homeserver, whose record names one by design. Redirects are still never
    /// followed. Clones share the list.
    pub fn allow_local_homeserver(&self, homeserver: &str) {
        if let Some(p) = &self.public {
            p.allow_local_homeserver(homeserver);
        }
    }

    /// The clients for a public read of `user`'s data: `None` on a testnet, and for the
    /// signed-in person's own data, by their session or as the node's owner ([`Self::set_owner`]):
    /// their homeserver is theirs to trust.
    fn public_reads_for(&self, user: &PublicKey, session: Option<&PubkySession>) -> Option<&PublicReads> {
        if session.is_some_and(|s| s.public_key() == *user) || self.is_owner(user) {
            return None;
        }
        self.public.as_ref()
    }

    fn is_owner(&self, user: &PublicKey) -> bool {
        self.owner.read().expect("owner lock").as_ref() == Some(user)
    }

    /// Ring sign-ins and sign-ups started here go through the relay inbox `inbox` (e.g.
    /// `http://127.0.0.1:<port>/inbox`) instead of pubky's public one. The link carries it, so
    /// the signer posts its approval there too.
    pub fn with_auth_relay(mut self, inbox: url::Url) -> Self {
        self.auth_relay = Some(inbox);
        self
    }

    /// The relay inbox set with [`Self::with_auth_relay`], if any.
    pub fn auth_relay(&self) -> Option<&url::Url> {
        self.auth_relay.as_ref()
    }

    /// A grant auth flow on this client, through [`Self::with_auth_relay`]'s relay when set.
    fn grant_flow(
        &self,
        caps: &pubky::Capabilities,
        kind: pubky::AuthFlowKind,
        client_id: pubky::ClientId,
    ) -> Result<pubky::PubkyGrantAuthFlow, HomeserverError> {
        Ok(match &self.auth_relay {
            Some(inbox) => pubky::PubkyGrantAuthFlow::builder(caps, kind, client_id)
                .client(self.pubky.client().clone())
                .relay(inbox.clone())
                .start()?,
            None => self.pubky.start_grant_auth_flow(caps, kind, client_id)?,
        })
    }

    pub fn network(&self) -> Network {
        self.network
    }

    /// Before a sign-in: the newest records of the homeservers it may route to, network-first
    /// ([`crate::records::freshen`]), so the grant exchange routes on the newest and not on the
    /// first record a relay or DHT node answered with: `target` (a signup's homeserver) when
    /// given; the homeserver of `identity` (the one signed in here before, whose `_pubky` record
    /// is freshened first) when known; the project's public homeserver always, to have it ready.
    ///
    /// All of it within [`crate::records::SIGN_IN_LOOKUPS`], the identity's record within
    /// [`crate::records::IDENTITY_STAGE`] and its homeserver's in the rest, each keeping time for
    /// the copy held here. On the public network, the record of the homeserver the sign-in routes
    /// to (`target`, else the identity's known homeserver) refuses it when it names only this
    /// machine or nothing is known of it. An unknown Ring approver selects no homeserver yet
    /// ([`crate::records::refusal`]), before its link exists; other homeservers' records never do.
    /// On a local testnet the local homeserver's record is loopback by nature.
    pub async fn fresh_for_sign_in(
        &self,
        identity: Option<&PublicKey>,
        target: Option<&PublicKey>,
        allow_local: bool,
    ) -> Result<Vec<crate::records::Freshened>, String> {
        self.sign_in_records(identity, target, allow_local, true, false)
            .await
    }

    /// [`Self::fresh_for_sign_in`] before a sign-in's link exists: also refused when `identity`
    /// (the one that approves) has no homeserver to route to ([`crate::records::unresolved_identity`]),
    /// so Ring's approval isn't spent on a sign-in that would fail after it. Not for a sign-in
    /// already approved (a lookup that times out then would end it after the approval).
    pub async fn fresh_before_sign_in_link(
        &self,
        identity: Option<&PublicKey>,
        target: Option<&PublicKey>,
        allow_local: bool,
    ) -> Result<Vec<crate::records::Freshened>, String> {
        self.sign_in_records(identity, target, allow_local, true, true)
            .await
    }

    /// [`Self::fresh_for_sign_in`] for a sign-in anyone allowed may approve (a controller or browser
    /// log in, which a listener on another homeserver may approve as well as the owner): the
    /// newest records of `likely` (the node's owner) and of the public homeserver are fetched
    /// the same way, to have them ready, but the approver isn't known yet, so no homeserver is
    /// selected and nothing found refuses the sign-in (an owner's homeserver that answers badly
    /// doesn't keep a listener from logging in).
    pub async fn warm_for_sign_in(
        &self,
        likely: Option<&PublicKey>,
        allow_local: bool,
    ) -> Result<Vec<crate::records::Freshened>, String> {
        self.sign_in_records(likely, None, allow_local, false, false)
            .await
    }

    /// The lookups of [`Self::fresh_for_sign_in`]; `identity_selects`: the identity is the one
    /// that approves, so its homeserver is the one the sign-in routes to; `before_link`: no link
    /// exists yet, so an approving identity with no homeserver found refuses.
    async fn sign_in_records(
        &self,
        identity: Option<&PublicKey>,
        target: Option<&PublicKey>,
        allow_local: bool,
        identity_selects: bool,
        before_link: bool,
    ) -> Result<Vec<crate::records::Freshened>, String> {
        use crate::records::{self, freshen_until, IDENTITY_STAGE, SIGN_IN_LOOKUPS};
        let pkarr = self.pubky.client().pkarr();
        let start = tokio::time::Instant::now();
        let public = PublicKey::try_from_z32(records::PUBLIC_HOMESERVER).map_err(|e| e.to_string())?;
        // Keys as z32 (a `PublicKey` displays as `pubky<z32>`)
        let mut first: Vec<&PublicKey> = vec![&public];
        if let Some(t) = target.filter(|t| **t != public) {
            first.push(t);
        }
        let ready = futures_util::future::join_all(
            first
                .iter()
                .map(|k| async move { freshen_until(pkarr, k, start + SIGN_IN_LOOKUPS).await.0 }),
        );
        // The identity's record, then the homeserver it names, alongside
        let own = async {
            let user = identity?;
            let (u, packet) = freshen_until(pkarr, user, start + IDENTITY_STAGE).await;
            tracing::info!(key = %u.key, from = ?u.from, "pkarr: the signed-in identity's record");
            let Some(named) = packet.as_ref().and_then(records::homeserver_in) else {
                return Some((u, None));
            };
            let fresh = if first.iter().any(|k| ***k == named) {
                None
            } else {
                Some(freshen_until(pkarr, &named, start + SIGN_IN_LOOKUPS).await.0)
            };
            Some((u, Some((named.to_string(), fresh))))
        };
        let (mut out, own) = futures_util::future::join(ready, own).await;
        let (looked_up, own) = match own {
            Some((u, own)) => (Some(u), own),
            None => (None, None),
        };
        // The identity that approves, whose homeserver couldn't be looked up: refused before the
        // link exists (a local homeserver needs no lookup on the wider network)
        if before_link
            && identity_selects
            && target.is_none()
            && self.network == Network::Mainnet
            && !allow_local
        {
            let named = own.as_ref().map(|(n, _)| n.as_str());
            if let Some(why) = looked_up
                .as_ref()
                .and_then(|u| records::unresolved_identity(u, named))
            {
                tracing::warn!(?out, identity = ?looked_up, "pkarr: sign-in not started: {why}");
                return Err(why);
            }
        }
        let selected = match (target, &own) {
            (Some(t), _) => Some(t.z32()),
            (None, Some((named, _))) if identity_selects => Some(named.clone()),
            // Only warmed: whoever approves decides where the sign-in goes
            (None, Some(_)) => None,
            // Ring chooses the approving identity. Warming PUBLIC does not select it.
            (None, None) => None,
        };
        if let Some((_, Some(f))) = own {
            out.push(f);
        }
        if self.network == Network::Mainnet {
            if let Some(why) = records::refusal(&out, selected.as_deref(), allow_local) {
                tracing::warn!(?out, ?selected, "pkarr: sign-in not started: {why}");
                return Err(why);
            }
        }
        Ok(out)
    }

    pub fn pubky(&self) -> &Pubky {
        &self.pubky
    }

    /// Restore a session from an exported grant secret. The secret works like
    /// a bearer token: keep it in the OS keychain, never log it.
    pub async fn restore_session(&self, secret: &str) -> Result<PubkySession, HomeserverError> {
        Ok(self.pubky.restore_session(secret).await?)
    }

    fn parse_key(z32: &str) -> Result<PublicKey, HomeserverError> {
        PublicKey::try_from(z32).map_err(|e| HomeserverError::Key(e.to_string()))
    }

    /// List a user's posts directory within `bounds`: public through anyone's view, private
    /// only with the owner's session.
    async fn list_posts(
        &self,
        user: &PublicKey,
        visibility: Visibility,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<Listing, HomeserverError> {
        self.list_dir(user, &visibility.posts_dir(), visibility, session, bounds)
            .await
    }

    /// The entry paths directly under `dir`, within `bounds`. A directory that does not exist
    /// yet (a fresh homeserver before the first write) lists as empty rather than failing.
    async fn list_dir(
        &self,
        user: &PublicKey,
        dir: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<Listing, HomeserverError> {
        self.list_paths(user, dir, visibility, session, true, bounds)
            .await
    }

    /// Direct entry paths under `dir` for `user_z32` (public or private with session), with
    /// completion tracking (`bounds`).
    pub async fn list_entries(
        &self,
        user_z32: &str,
        dir: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<Listing, HomeserverError> {
        let user = Self::parse_key(user_z32)?;
        self.list_paths(&user, dir, visibility, session, true, bounds)
            .await
    }

    /// The file paths under `dir` at any depth (a v1 post tree is `{id}/{editId}.json`), within
    /// `bounds`.
    pub async fn list_tree(
        &self,
        user_z32: &str,
        dir: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<Listing, HomeserverError> {
        let user = Self::parse_key(user_z32)?;
        self.list_paths(&user, dir, visibility, session, false, bounds)
            .await
    }

    /// The newest version of every v1 post of a user under one root and namespace, within
    /// `bounds`, and whether the listing was complete. Newest first ([`ListBounds::SHARED`]) a
    /// cut listing holds the newest posts, each with its newest version first.
    pub async fn v1_heads(
        &self,
        user_z32: &str,
        root: crate::v1::Root,
        namespace: &str,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<(std::collections::BTreeMap<String, crate::v1::Head>, bool), HomeserverError> {
        let (heads, _, complete) = self
            .v1_heads_with_deleted(user_z32, root, namespace, session, bounds)
            .await?;
        Ok((heads, complete))
    }

    /// Like [`Self::v1_heads`], also returning private deletion mark IDs (`/priv/social/v1/posts/{id}/deleted.json`).
    pub async fn v1_heads_with_deleted(
        &self,
        user_z32: &str,
        root: crate::v1::Root,
        namespace: &str,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<
        (
            std::collections::BTreeMap<String, crate::v1::Head>,
            std::collections::HashSet<String>,
            bool,
        ),
        HomeserverError,
    > {
        v1_heads_and_deleted_with(root, namespace, |dir| async move {
            self.list_tree_dir(user_z32, &dir, root, session, bounds).await
        })
        .await
    }

    async fn list_tree_dir(
        &self,
        user_z32: &str,
        dir: &str,
        root: crate::v1::Root,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<Listing, HomeserverError> {
        let visibility = match root {
            crate::v1::Root::Pub => Visibility::Public,
            crate::v1::Root::Priv => Visibility::Private,
        };
        self.list_tree(user_z32, dir, visibility, session, bounds).await
    }

    /// The body at `path` of a user's storage.
    pub async fn get_bytes(
        &self,
        user_z32: &str,
        path: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
    ) -> Result<Vec<u8>, HomeserverError> {
        let user = Self::parse_key(user_z32)?;
        self.fetch(&user, path, visibility, session).await
    }

    /// The signed-in user's v1 bookmarks of music URLs and public posts: `(path, uri, created_at)`.
    /// Bookmarks of anything else, and invalid ones, are skipped.
    pub async fn read_v1_bookmarks(
        &self,
        session: &PubkySession,
    ) -> Result<Vec<(String, String, i64)>, HomeserverError> {
        self.read_v1_bookmarks_except(session, &Default::default()).await
    }

    /// The same, without downloading the bookmarks the caller already knows: `known` maps a
    /// bookmark's file name to its URI and time, and a listed file of that name is taken
    /// from it. A sync then costs a listing, not one request per bookmark.
    /// Like [`Self::read_v1_bookmarks_except`], also returning whether the `/priv/social/v1/bookmarks/`
    /// directory listing was complete (`ListBounds::OWNER`).
    pub async fn read_v1_bookmarks_except_checked(
        &self,
        session: &PubkySession,
        known: &std::collections::HashMap<String, (String, i64)>,
    ) -> Result<(Vec<(String, String, i64)>, bool), HomeserverError> {
        let user = session.public_key();
        let mut out = Vec::new();
        let mut unknown = Vec::new();
        let listing = self
            .list_dir(
                &user,
                &crate::v1::bookmarks_dir(),
                Visibility::Private,
                Some(session),
                ListBounds::OWNER,
            )
            .await?;
        for path in listing.entries {
            match known.get(file_name(&path)) {
                Some((uri, created_at)) => out.push((path, uri.clone(), *created_at)),
                None => unknown.push(path),
            }
        }
        // A bookmark removed between the listing and its fetch (in another app) is simply gone
        for (path, bytes) in self
            .fetch_present(&user, unknown, Visibility::Private, Some(session))
            .await?
        {
            if let Some((uri, created_at)) = crate::v1::music_bookmark(&path, &bytes) {
                out.push((path, uri, created_at));
            }
        }
        Ok((out, listing.complete))
    }

    pub async fn read_v1_bookmarks_except(
        &self,
        session: &PubkySession,
        known: &std::collections::HashMap<String, (String, i64)>,
    ) -> Result<Vec<(String, String, i64)>, HomeserverError> {
        Ok(self.read_v1_bookmarks_except_checked(session, known).await?.0)
    }

    /// Fetch many paths [`FETCH_AT_ONCE`] at a time, results in the order of `paths`: a sync of
    /// hundreds of objects was one request after another (STEWARD-FIX-pubky-signin-speed.md).
    async fn fetch_many(
        &self,
        user: &PublicKey,
        paths: Vec<String>,
        visibility: Visibility,
        session: Option<&PubkySession>,
    ) -> Result<Vec<(String, Vec<u8>)>, HomeserverError> {
        use futures_util::StreamExt;
        let results: Vec<(String, Result<Vec<u8>, HomeserverError>)> = futures_util::stream::iter(paths)
            .map(|path| async move {
                let r = self.fetch(user, &path, visibility, session).await;
                (path, r)
            })
            .buffered(FETCH_AT_ONCE)
            .collect()
            .await;
        results.into_iter().map(|(p, r)| r.map(|b| (p, b))).collect()
    }

    /// [`Self::fetch_many`], leaving out a file that is gone (404) since it was listed.
    async fn fetch_present(
        &self,
        user: &PublicKey,
        paths: Vec<String>,
        visibility: Visibility,
        session: Option<&PubkySession>,
    ) -> Result<Vec<(String, Vec<u8>)>, HomeserverError> {
        use futures_util::StreamExt;
        let results: Vec<(String, Result<Vec<u8>, HomeserverError>)> = futures_util::stream::iter(paths)
            .map(|path| async move {
                let r = self.fetch(user, &path, visibility, session).await;
                (path, r)
            })
            .buffered(FETCH_AT_ONCE)
            .collect()
            .await;
        results
            .into_iter()
            .filter_map(|(p, r)| match r {
                Ok(b) => Some(Ok((p, b))),
                Err(HomeserverError::Pubky(e)) if is_not_found(&e) => None,
                Err(e) => Some(Err(e)),
            })
            .collect()
    }

    async fn list_paths(
        &self,
        user: &PublicKey,
        dir: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
        shallow: bool,
        bounds: ListBounds,
    ) -> Result<Listing, HomeserverError> {
        if visibility == Visibility::Private && session.is_none() {
            return Err(HomeserverError::NeedsSession);
        }
        // A listing with a byte budget (a listener's homeserver) is read by the node itself, each
        // page's body capped before it is held or parsed: the SDK reads a page whole. A legacy
        // cookie session keeps the SDK's request (its credential is the SDK's own).
        let capped = if bounds.max_bytes < usize::MAX
            && (visibility == Visibility::Public || session.is_some_and(|s| s.as_grant().is_some()))
        {
            let page = LIST_LIMIT as usize;
            Some(
                bounds
                    .max_bytes
                    .min(page.saturating_mul(bounds.max_entry_bytes.saturating_add(LIST_LINE_SLACK))),
            )
        } else {
            None
        };
        let reads = match visibility {
            Visibility::Public => self.public_reads_for(user, session),
            Visibility::Private => None,
        };
        list_within(bounds, dir, |cursor| async move {
            if let Some(reads) = reads {
                return within(OBJECT_TIMEOUT, async {
                    let url = list_url(user.clone(), dir, shallow, bounds.newest_first, cursor.as_deref())?;
                    let resp = reads.get(&self.pubky, user, dir, url.query()).await?;
                    list_page_of(resp, capped.unwrap_or(usize::MAX)).await
                })
                .await;
            }
            if let Some(max) = capped {
                return within(OBJECT_TIMEOUT, async {
                    let (client, owner, bearer) = match (visibility, session) {
                        (Visibility::Private, Some(session)) => (
                            session.client(),
                            session.public_key(),
                            Some(grant_bearer(session).await?),
                        ),
                        (Visibility::Private, None) => return Err(HomeserverError::NeedsSession),
                        (Visibility::Public, _) => (self.pubky.client(), user.clone(), None),
                    };
                    let url = list_url(owner, dir, shallow, bounds.newest_first, cursor.as_deref())?;
                    let mut request = client.request_async(reqwest::Method::GET, url).await?;
                    if let Some(bearer) = bearer {
                        request = request.bearer_auth(bearer);
                    }
                    list_page_within(request, max).await
                })
                .await;
            }
            let page = match (visibility, session) {
                (Visibility::Public, _) => {
                    let public = self.pubky.public_storage();
                    let mut b = public
                        .list((user, dir))?
                        .limit(LIST_LIMIT)
                        .shallow(shallow)
                        .reverse(bounds.newest_first);
                    if let Some(c) = &cursor {
                        b = b.cursor(c);
                    }
                    within(OBJECT_TIMEOUT, async { Ok(b.send().await) }).await?
                }
                (Visibility::Private, Some(session)) => {
                    let storage = session.storage();
                    let mut b = storage
                        .list(dir)?
                        .limit(LIST_LIMIT)
                        .shallow(shallow)
                        .reverse(bounds.newest_first);
                    if let Some(c) = &cursor {
                        b = b.cursor(c);
                    }
                    within(OBJECT_TIMEOUT, async { Ok(b.send().await) }).await?
                }
                (Visibility::Private, None) => return Err(HomeserverError::NeedsSession),
            };
            match page {
                Ok(p) => Ok(Some(
                    p.into_iter()
                        .map(|e| (e.path.to_string(), e.to_pubky_url()))
                        .collect(),
                )),
                Err(e) if is_not_found(&e) => Ok(None),
                Err(e) => Err(e.into()),
            }
        })
        .await
    }

    async fn fetch(
        &self,
        user: &PublicKey,
        path: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
    ) -> Result<Vec<u8>, HomeserverError> {
        within(OBJECT_TIMEOUT, async {
            let resp = match (visibility, session) {
                (Visibility::Public, _) => match self.public_reads_for(user, session) {
                    Some(reads) => server_status(reads.get(&self.pubky, user, path, None).await?)?,
                    None => self.pubky.public_storage().get((user, path)).await?,
                },
                (Visibility::Private, Some(session)) => session.storage().get(path).await?,
                (Visibility::Private, None) => return Err(HomeserverError::NeedsSession),
            };
            read_capped(resp, OBJECT_MAX, STALL_TIMEOUT).await
        })
        .await
    }

    /// Every music post of a user: `(path, post)`. Ordinary posts are
    /// skipped silently; invalid music envelopes are skipped with a warning
    /// (an indexer never trusts a homeserver body). Private posts need the
    /// owner's session.
    pub async fn read_music_posts(
        &self,
        user_z32: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
        bounds: ListBounds,
    ) -> Result<Vec<(String, MusicPost)>, HomeserverError> {
        let user = Self::parse_key(user_z32)?;
        let mut out = Vec::new();
        let paths = self.list_posts(&user, visibility, session, bounds).await?.entries;
        for (path, bytes) in self.fetch_many(&user, paths, visibility, session).await? {
            let id = path.rsplit('/').next().unwrap_or("").to_string();
            match MusicPost::try_from_bytes(&bytes, &id) {
                Ok(Some(post)) => out.push((path, post)),
                Ok(None) => {}
                Err(source) => tracing::warn!(%path, %source, "skipping invalid music post"),
            }
        }
        Ok(out)
    }

    /// The user's older `pubky.app` bookmarks of music URLs under `visibility`; other
    /// bookmarks (of posts) are skipped.
    pub async fn read_legacy_bookmarks(
        &self,
        user_z32: &str,
        visibility: Visibility,
        session: Option<&PubkySession>,
    ) -> Result<Vec<(String, Bookmark)>, HomeserverError> {
        let user = Self::parse_key(user_z32)?;
        let dir = Bookmark::dir(visibility);
        let mut out = Vec::new();
        let paths = self
            .list_dir(&user, &dir, visibility, session, ListBounds::OWNER)
            .await?
            .entries;
        for (path, bytes) in self.fetch_many(&user, paths, visibility, session).await? {
            let id = path.rsplit('/').next().unwrap_or("").to_string();
            match serde_json::from_slice::<pubky_app_specs::PubkyAppBookmark>(&bytes) {
                Ok(b) => {
                    if let Some(f) = Bookmark::from_bookmark(&id, &b) {
                        out.push((path, f));
                    }
                }
                Err(e) => tracing::warn!(%path, error = %e, "skipping invalid bookmark"),
            }
        }
        Ok(out)
    }

    /// A user's public tags on music URLs; other tags skipped. Reads `/pub/social/v1/tags/`
    /// and the two older folders.
    pub async fn read_music_tags(&self, user_z32: &str) -> Result<RemoteTags, HomeserverError> {
        self.read_music_tags_in(user_z32, &Default::default(), true, true)
            .await
    }

    /// The music tags whose id is not in `known` (the ones the caller has, or knows are not
    /// music): listed, never downloaded again. Reads `/pub/social/v1/tags/`; with `app_dir` also
    /// `/pub/pubky.music/tags/`, and with `legacy_dir` `/pub/pubky.app/tags/`: the folders the
    /// node wrote to before, until it has moved its tags out (the legacy one holds other apps'
    /// tags too: hundreds for an active user).
    pub async fn read_music_tags_in(
        &self,
        user_z32: &str,
        known: &std::collections::HashSet<String>,
        app_dir: bool,
        legacy_dir: bool,
    ) -> Result<RemoteTags, HomeserverError> {
        self.read_music_tags_in_known(user_z32, known, app_dir, legacy_dir, &Default::default())
            .await
    }

    /// Like [`Self::read_music_tags_in`], taking post tags only when their target is in `known_posts`.
    pub async fn read_music_tags_in_known(
        &self,
        user_z32: &str,
        known: &std::collections::HashSet<String>,
        app_dir: bool,
        legacy_dir: bool,
        known_posts: &std::collections::HashSet<String>,
    ) -> Result<RemoteTags, HomeserverError> {
        let user = Self::parse_key(user_z32)?;
        read_music_tags_in_known_with(
            known,
            app_dir,
            legacy_dir,
            known_posts,
            |dir| {
                let user = user.clone();
                async move {
                    self.list_dir(&user, &dir, Visibility::Public, None, ListBounds::OWNER)
                        .await
                }
            },
            |path| {
                let user = user.clone();
                async move { self.fetch(&user, &path, Visibility::Public, None).await }
            },
        )
        .await
    }

    /// The public paths under `dir` of the owner (`/pub/...`), e.g. to check where tags live
    /// ([`ListBounds::OWNER`]).
    pub async fn public_paths(&self, user_z32: &str, dir: &str) -> Result<Vec<String>, HomeserverError> {
        let user = Self::parse_key(user_z32)?;
        Ok(self
            .list_dir(&user, dir, Visibility::Public, None, ListBounds::OWNER)
            .await?
            .entries)
    }

    /// Ask the owner's homeserver right now whether `/pub/social/v1/posts/{post_id}/` holds any
    /// file (never parses file bodies). Error, timeout, or cut empty listing -> `Unknown`.
    pub async fn has_public_post(&self, session: &PubkySession, post_id: &str) -> PublicPostState {
        let bounds = ListBounds {
            max_entries: 1,
            max_pages: 1,
            whole: false,
            deadline: std::time::Duration::from_secs(6),
            ..ListBounds::OWNER
        };
        has_public_post_with(post_id, |dir| async move {
            self.list_dir(
                &session.public_key(),
                &dir,
                Visibility::Public,
                Some(session),
                bounds,
            )
            .await
        })
        .await
    }

    /// Move the user's tags on external links out of `dir` (an older folder of `PubkyAppTag`s:
    /// `/pub/pubky.app/tags/` or `/pub/pubky.music/tags/`) to social v1 tags in
    /// `/pub/social/v1/tags/` (same id, uri, label and time). Tags on `pubky://` objects, and
    /// ones v1 refuses, stay. Safe to run again: a tag already moved is written again and
    /// deleted at the old path. Returns (moved, kept).
    pub async fn move_tags_to_v1(
        &self,
        session: &PubkySession,
        dir: &str,
        still: &(dyn Fn() -> bool + Sync),
    ) -> Result<(usize, usize), HomeserverError> {
        let user = session.public_key();
        let paths = self
            .list_dir(&user, dir, Visibility::Public, None, ListBounds::OWNER)
            .await?
            .entries;
        let (mut moved, mut kept) = (0, 0);
        // The legacy folder also holds other apps' tags: read 8 at a time (a node runs this once)
        for (path, bytes) in self.fetch_many(&user, paths, Visibility::Public, None).await? {
            let Ok(tag) = serde_json::from_slice::<pubky_app_specs::PubkyAppTag>(&bytes) else {
                kept += 1;
                continue;
            };
            if tag.uri.starts_with("pubky://") {
                kept += 1;
                continue;
            }
            let Ok((v1_tag, _, v1_path)) = crate::v1::music_tag(&tag.uri, &tag.label, tag.created_at) else {
                tracing::warn!(%path, "a tag social v1 refuses stays where it is");
                kept += 1;
                continue;
            };
            // Each write and delete only while the caller's session is still the one to write
            if !still() {
                return Err(HomeserverError::Transport(REPLACED.into()));
            }
            self.put_object(session, &v1_path, &v1_tag).await?;
            if !still() {
                return Err(HomeserverError::Transport(REPLACED.into()));
            }
            self.delete(session, &path).await?;
            moved += 1;
        }
        Ok((moved, kept))
    }

    /// [`Self::write_object`] for what the node does by itself: Nexus isn't told.
    async fn put_object<T: Serialize + Sync + ?Sized>(
        &self,
        session: &PubkySession,
        path: &str,
        object: &T,
    ) -> Result<(), HomeserverError> {
        session.storage().put_json(path, object).await?;
        Ok(())
    }

    /// Write any object to its session-relative path (`Meta::path`). A public one makes the person
    /// known to Nexus ([`crate::NexusNotice`]), when this client has a notice.
    pub async fn write_object<T: Serialize + Sync + ?Sized>(
        &self,
        session: &PubkySession,
        path: &str,
        object: &T,
    ) -> Result<(), HomeserverError> {
        self.put_object(session, path, object).await?;
        if let Some(notice) = self.nexus_notice() {
            notice.written(path, &session.public_key().z32());
        }
        Ok(())
    }

    /// Delete an object the user wrote (remove a playlist, retract a review).
    pub async fn delete(&self, session: &PubkySession, path: &str) -> Result<(), HomeserverError> {
        session.storage().delete(path).await?;
        Ok(())
    }

    /// Write or delete a follow record in both `/pub/social/v1/follows/<id>.json` and
    /// `/pub/pubky.app/follows/<id>` (so Nexus sees the follow today).
    ///
    /// Returns `Ok(true)` when both v1 and `pubky.app` succeeded, `Ok(false)` when only v1 was
    /// written/deleted because the `pubky.app` write was refused for lacking permissions (`v1 only`).
    pub async fn write_follow(
        &self,
        session: &PubkySession,
        id: &str,
        on: bool,
    ) -> Result<bool, HomeserverError> {
        use pubky_social_specs::traits::HasIdPath;
        Self::parse_key(id)?;
        let v1_path = pubky_social_specs::PubkySocialFollow::create_path(id);
        let legacy_path = format!("/pub/pubky.app/follows/{id}");
        if on {
            self.write_object(session, &v1_path, &pubky_social_specs::PubkySocialFollow::new())
                .await?;
            match self
                .write_object(session, &legacy_path, &pubky_app_specs::PubkyAppFollow::new())
                .await
            {
                Ok(()) => Ok(true),
                Err(e) if is_capability_error(&e.to_string()) => {
                    tracing::warn!(%legacy_path, error = %e, "followed on v1 only");
                    Ok(false)
                }
                Err(e) => Err(e),
            }
        } else {
            let gone = |r: Result<(), HomeserverError>| match r {
                Err(e) if e.is_not_found() => Ok(()),
                r => r,
            };
            gone(self.delete(session, &v1_path).await)?;
            match gone(self.delete(session, &legacy_path).await) {
                Ok(()) => Ok(true),
                Err(e) if is_capability_error(&e.to_string()) => {
                    tracing::warn!(%legacy_path, error = %e, "unfollowed on v1 only");
                    Ok(false)
                }
                Err(e) => Err(e),
            }
        }
    }

    // ---- private files (audio the user keeps on their homeserver) ----

    /// Upload bytes to a private path (`/priv/…`). Audio never goes under
    /// `/pub/` (constraint 2); this refuses public paths outright.
    pub async fn upload_private(
        &self,
        session: &PubkySession,
        path: &str,
        bytes: Vec<u8>,
    ) -> Result<(), HomeserverError> {
        if !path.starts_with(PRIVATE_FILES_DIR) {
            return Err(HomeserverError::Transport(format!(
                "refusing to upload audio outside {PRIVATE_FILES_DIR}: {path}"
            )));
        }
        session.storage().put(path, bytes).await?;
        Ok(())
    }

    /// The same, sent no faster than `bytes_per_sec` (`None`: as fast as the line allows). The
    /// node's uplink also carries its pages and the music it streams to a browser away from home:
    /// a copy at full speed starved both (owner, 2026-10-22).
    pub async fn upload_private_paced(
        &self,
        session: &PubkySession,
        path: &str,
        bytes: Vec<u8>,
        bytes_per_sec: Option<u64>,
    ) -> Result<(), HomeserverError> {
        let Some(rate) = bytes_per_sec.filter(|r| *r > 0) else {
            return self.upload_private(session, path, bytes).await;
        };
        if !path.starts_with(PRIVATE_FILES_DIR) {
            return Err(HomeserverError::Transport(format!(
                "refusing to upload audio outside {PRIVATE_FILES_DIR}: {path}"
            )));
        }
        let len = bytes.len() as u64;
        let data = bytes::Bytes::from(bytes);
        let start = tokio::time::Instant::now();
        const CHUNK: usize = 64 * 1024;
        let stream = futures_util::stream::unfold(0usize, move |sent| {
            let data = data.clone();
            async move {
                if sent >= data.len() {
                    return None;
                }
                // Wait until this chunk is due at the chosen rate
                let due = start + std::time::Duration::from_secs_f64(sent as f64 / rate as f64);
                tokio::time::sleep_until(due).await;
                let end = (sent + CHUNK).min(data.len());
                Some((Ok::<_, std::io::Error>(data.slice(sent..end)), end))
            }
        });
        let body = reqwest::Body::wrap_stream(stream);
        tracing::debug!(path, len, rate, "paced upload");
        session.storage().put(path, body).await?;
        Ok(())
    }

    /// Uploads the file at `local` to `path` (under the private files folder) as it is read, never
    /// whole in memory.
    pub async fn upload_private_file(
        &self,
        session: &PubkySession,
        path: &str,
        local: &std::path::Path,
    ) -> Result<(), HomeserverError> {
        if !path.starts_with(PRIVATE_FILES_DIR) {
            return Err(HomeserverError::Transport(format!(
                "refusing to upload audio outside {PRIVATE_FILES_DIR}: {path}"
            )));
        }
        let file = tokio::fs::File::open(local)
            .await
            .map_err(|e| HomeserverError::Transport(format!("{}: {e}", local.display())))?;
        let stream = futures_util::stream::try_unfold(file, |mut f| async move {
            use tokio::io::AsyncReadExt;
            let mut buf = vec![0u8; 256 * 1024];
            let n = f.read(&mut buf).await?;
            if n == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            buf.truncate(n);
            Ok(Some((bytes::Bytes::from(buf), f)))
        });
        session
            .storage()
            .put(path, reqwest::Body::wrap_stream(stream))
            .await?;
        Ok(())
    }

    /// The names of every file under the private files folder (complete, or an error), without
    /// their sizes: one request per page of the listing.
    pub async fn list_private_file_names(
        &self,
        session: &PubkySession,
    ) -> Result<Vec<String>, HomeserverError> {
        let storage = session.storage();
        let listing = list_within(ListBounds::OWNER, PRIVATE_FILES_DIR, |cursor| {
            let storage = &storage;
            async move {
                let mut b = storage.list(PRIVATE_FILES_DIR)?.limit(LIST_LIMIT).shallow(true);
                if let Some(c) = &cursor {
                    b = b.cursor(c);
                }
                match within(OBJECT_TIMEOUT, async { Ok(b.send().await) }).await? {
                    Ok(p) => Ok(Some(
                        p.into_iter()
                            .map(|e| (e.path.to_string(), e.to_pubky_url()))
                            .collect(),
                    )),
                    Err(e) if is_not_found(&e) => Ok(None),
                    Err(e) => Err(e.into()),
                }
            }
        })
        .await?;
        Ok(listing
            .entries
            .into_iter()
            .map(|path: String| path.rsplit('/').next().unwrap_or(&path).to_string())
            .collect())
    }

    /// Check authenticated private storage with one bounded listing, not a file inventory.
    /// A new account's missing directory is healthy; access and transport errors propagate.
    pub async fn probe_private_storage(&self, session: &PubkySession) -> Result<(), HomeserverError> {
        let storage = session.storage();
        match storage
            .list(PRIVATE_FILES_DIR)?
            .limit(1)
            .shallow(true)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(e) if is_not_found(&e) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Every file under the private files folder, with size when the homeserver reports it
    /// ([`ListBounds::OWNER`]: complete, or an error).
    pub async fn list_private_files(
        &self,
        session: &PubkySession,
    ) -> Result<Vec<RemoteFile>, HomeserverError> {
        self.list_private_files_within(session, ListBounds::OWNER).await
    }

    /// [`NodeHomeserver::list_private_files`] within `bounds`, which cover the listing's pages;
    /// the size of each file is then read [`FETCH_AT_ONCE`] at a time, each read within
    /// [`OBJECT_TIMEOUT`] (a size that can't be read is `None`), so a large folder on a slow
    /// homeserver lists in the time its pages take, not one round trip per file.
    pub async fn list_private_files_within(
        &self,
        session: &PubkySession,
        bounds: ListBounds,
    ) -> Result<Vec<RemoteFile>, HomeserverError> {
        let storage = session.storage();
        let listing = list_within(bounds, PRIVATE_FILES_DIR, |cursor| {
            let storage = &storage;
            async move {
                let mut b = storage.list(PRIVATE_FILES_DIR)?.limit(LIST_LIMIT).shallow(true);
                if let Some(c) = &cursor {
                    b = b.cursor(c);
                }
                match within(OBJECT_TIMEOUT, async { Ok(b.send().await) }).await? {
                    Ok(p) => Ok(Some(
                        p.into_iter()
                            .map(|e| (e.path.to_string(), e.to_pubky_url()))
                            .collect(),
                    )),
                    Err(e) if is_not_found(&e) => Ok(None),
                    Err(e) => Err(e.into()),
                }
            }
        })
        .await?;
        let storage = &storage;
        Ok(sizes_within(listing.entries, OBJECT_TIMEOUT, |path| async move {
            storage
                .stats(path.as_str())
                .await
                .ok()
                .flatten()
                .and_then(|s| s.content_length)
        })
        .await)
    }

    /// The size of one private file, as the homeserver reports it (`None`: not there; `Some(None)`:
    /// there, its size not given).
    pub async fn stat_private(
        &self,
        session: &PubkySession,
        path: &str,
    ) -> Result<Option<Option<u64>>, HomeserverError> {
        Ok(session.storage().stats(path).await?.map(|s| s.content_length))
    }

    /// Remove one private file (only under the files folder).
    pub async fn delete_private(&self, session: &PubkySession, path: &str) -> Result<(), HomeserverError> {
        if !path.starts_with(PRIVATE_FILES_DIR) {
            return Err(HomeserverError::Transport(format!(
                "refusing to delete outside {PRIVATE_FILES_DIR}: {path}"
            )));
        }
        session.storage().delete(path).await?;
        Ok(())
    }

    /// Download a private file into a new file `dest` (an error when it is there) as it arrives
    /// (no whole file in memory), no faster
    /// than `bytes_per_sec` when set; `progress` hears each chunk's size and returns `false` to
    /// stop (the partial file is removed). Returns the bytes written.
    pub async fn download_private_to(
        &self,
        session: &PubkySession,
        path: &str,
        dest: &std::path::Path,
        bytes_per_sec: Option<u64>,
        mut progress: impl FnMut(u64) -> bool,
    ) -> Result<u64, HomeserverError> {
        use tokio::io::AsyncWriteExt;
        let io = |e: std::io::Error| HomeserverError::Transport(format!("{}: {e}", dest.display()));
        let mut resp = within(STALL_TIMEOUT, async { Ok(session.storage().get(path).await?) }).await?;
        let mut file = new_download_file(dest).await.map_err(io)?;
        let start = tokio::time::Instant::now();
        let mut written: u64 = 0;
        // No limit on the whole download (a big file at a paced rate takes long), only on a stall
        while let Some(chunk) = within(STALL_TIMEOUT, async {
            resp.chunk()
                .await
                .map_err(|e| HomeserverError::Transport(e.to_string()))
        })
        .await?
        {
            file.write_all(&chunk).await.map_err(io)?;
            written += chunk.len() as u64;
            if !progress(chunk.len() as u64) {
                drop(file);
                let _ = tokio::fs::remove_file(dest).await;
                return Err(HomeserverError::Transport("cancelled".into()));
            }
            if let Some(rate) = bytes_per_sec.filter(|r| *r > 0) {
                let due = start + std::time::Duration::from_secs_f64(written as f64 / rate as f64);
                tokio::time::sleep_until(due).await;
            }
        }
        file.flush().await.map_err(io)?;
        file.sync_all().await.map_err(io)?;
        Ok(written)
    }

    /// A private file whole in memory, at most [`FILE_MAX`]; music files go to disk with
    /// [`Self::download_private_to`].
    pub async fn download_private(
        &self,
        session: &PubkySession,
        path: &str,
    ) -> Result<Vec<u8>, HomeserverError> {
        let resp = within(STALL_TIMEOUT, async { Ok(session.storage().get(path).await?) }).await?;
        read_capped(resp, FILE_MAX, STALL_TIMEOUT).await
    }
}

/// Where the user's own audio files live on the homeserver: private, never `/pub/`.
pub const PRIVATE_FILES_DIR: &str = pm_appdata::paths::FILES_DIR;
/// Where a node publishes how to reach it, readable only by the owner (ADR 0008).
pub const NODE_RECORD_PATH: &str = pm_appdata::paths::NODE_RECORD_PATH;
/// The node's settings (contact, folders, renderers, DSP, library and Home choices), so a
/// reinstalled or replaced node restores them after one Ring sign-in. Never a sign-in or a token:
/// the file is plain JSON the homeserver's operator can read.
pub const NODE_SETTINGS_PATH: &str = pm_appdata::paths::NODE_SETTINGS_PATH;
/// The largest settings copy read back ([`NodeHomeserver::read_node_settings`]); a node writes a
/// few kilobytes.
pub const NODE_SETTINGS_MAX: usize = 32 * 1024 * 1024;
/// The person's own preferences ("You" in Settings), read and written by every node they use.
pub const PREFS_PATH: &str = pm_appdata::paths::PREFS_PATH;

/// How the user's own devices find their node (ADR 0008).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct NodeRecord {
    pub name: String,
    /// HTTP(S) origin of the `/v1` API as the user's devices can reach it.
    pub api_url: String,
    /// Never written: the record says where the node is, not how to sign in to it. A device gets
    /// its own credential by signing in to the node with Pubky Ring (ADR 0008). Read only to
    /// recognise a record an older version wrote with the node's API token in it, so the node can
    /// replace that token.
    #[serde(default, skip_serializing)]
    pub token: String,
    pub version: String,
    /// Microseconds.
    pub updated_at: i64,
    /// The node's iroh key when remote access is on (ADR 0013): dial it from anywhere.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub iroh: String,
    /// The public key (z32) of the homeserver installed with this node (deploy/bundle), when it
    /// runs one: the person's devices compare it with their own homeserver (phone mode keeps the
    /// songs added on the phone there by default when it is the same).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_homeserver: Option<String>,
}

impl NodeHomeserver {
    pub async fn publish_node_record(
        &self,
        session: &PubkySession,
        record: &NodeRecord,
    ) -> Result<(), HomeserverError> {
        self.write_object(session, NODE_RECORD_PATH, record).await
    }

    /// The owner's node settings backup, written by the node after every sync.
    pub async fn write_node_settings(
        &self,
        session: &PubkySession,
        settings: &serde_json::Value,
    ) -> Result<(), HomeserverError> {
        self.write_object(session, NODE_SETTINGS_PATH, settings).await
    }

    pub async fn write_prefs(
        &self,
        session: &PubkySession,
        prefs: &serde_json::Value,
    ) -> Result<(), HomeserverError> {
        self.write_object(session, PREFS_PATH, prefs).await
    }

    pub async fn read_prefs(
        &self,
        session: &PubkySession,
    ) -> Result<Option<serde_json::Value>, HomeserverError> {
        // One request: a 404 means there are none yet
        match session.storage().get_json(PREFS_PATH).await {
            Ok(v) => Ok(Some(v)),
            Err(e) if is_not_found(&e) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// The owner's node settings backup ([`NODE_SETTINGS_PATH`]), `None` when there is none. A
    /// file that is there but is not JSON (cut short, written by something else) reads as
    /// `Some(Value::Null)`: there is a copy, and nothing in it can be restored. Errors are the
    /// homeserver's or the transport's only.
    pub async fn read_node_settings(
        &self,
        session: &PubkySession,
    ) -> Result<Option<serde_json::Value>, HomeserverError> {
        let storage = session.storage();
        if !storage.exists(NODE_SETTINGS_PATH).await? {
            return Ok(None);
        }
        // The whole read within one limit (a body sent a byte now and then too)
        let bytes = within(OBJECT_TIMEOUT, async {
            let resp = storage.get(NODE_SETTINGS_PATH).await?;
            read_capped(resp, NODE_SETTINGS_MAX, OBJECT_TIMEOUT).await
        })
        .await?;
        Ok(Some(
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
        ))
    }

    /// The owner's node record, if a node published one.
    pub async fn read_node_record(
        &self,
        session: &PubkySession,
    ) -> Result<Option<NodeRecord>, HomeserverError> {
        let storage = session.storage();
        if !storage.exists(NODE_RECORD_PATH).await? {
            return Ok(None);
        }
        let record: NodeRecord = storage.get_json(NODE_RECORD_PATH).await?;
        Ok(Some(record))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RemoteFile {
    /// Owner-relative path, e.g. `/priv/pubky.music/files/<hash>-<name>`.
    pub path: String,
    pub size: Option<u64>,
}

impl RemoteFile {
    pub fn name(&self) -> &str {
        self.path.rsplit('/').next().unwrap_or(&self.path)
    }
}

/// Sign-in through Pubky Ring (M9): start a grant auth flow, show the URL
/// (or a QR of it) to the user, await approval, keep the exported secret.
pub struct LoginFlow {
    flow: pubky::PubkyGrantAuthFlow,
    url: String,
}

/// What the node asks for: its own private folders, pubky.app objects, its
/// public tag namespace (`/pub/pubky.music/`, where Nexus indexes tags on
/// external links today), and the v1 social and music namespaces it moves to
/// (`social/v1`, `music/v1`; STEWARD-PLAN step 3), so one approval covers both.
///
/// The app's private folder is asked for by its parts (the node record, the settings backup, the
/// person's preferences, their files, the sources vault), never as `/priv/pubky.music/` itself:
/// pubky's canonical form drops a capability that a broader one covers, so a signer or a
/// homeserver that normalises would lose the vault capability, and the vault counts only when it
/// is named itself. A session from before, with the whole folder, still covers every part.
pub const LOGIN_CAPABILITIES: &str = "/priv/pubky.music/vault/:rw,/priv/pubky.music/node.json:rw,/priv/pubky.music/settings.json:rw,/priv/pubky.music/prefs.json:rw,/priv/pubky.music/files/:rw,/pub/pubky.music/:rw,/priv/pubky.app/:rw,/pub/pubky.app/:rw,/pub/social/v1/:rw,/priv/social/v1/:rw,/pub/music/v1/:rw,/priv/music/v1/:rw";

/// What the app asks for in phone mode (no node): the sources vault (named on its own, as
/// `crates/pm-appdata/VAULT.md` requires), the shared preferences, the files folder, the node's
/// record (read only: whether the homeserver is a node's own), the social and music posts
/// (Collections, Bookmarks, listens, reviews, tags, v1 follows), and ONLY `/pub/pubky.app/follows/`
/// so follows made on a phone are indexed by today's Nexus without opening `/pub/pubky.app/`.
/// Never `/priv/pubky.music/` as a whole.
pub const PHONE_CAPABILITIES: &str = "/priv/pubky.music/vault/:rw,/priv/pubky.music/prefs.json:rw,/priv/pubky.music/home.json:rw,/priv/pubky.music/files/:rw,/priv/pubky.music/node.json:r,/priv/pubky.music/settings.json:r,/pub/social/v1/:rw,/priv/social/v1/:rw,/pub/music/v1/:rw,/priv/music/v1/:rw,/pub/pubky.app/follows/:rw";

/// The capabilities in `wanted` (a list like [`LOGIN_CAPABILITIES`]) that `granted` does not
/// cover. A granted `scope:actions` covers a wanted one when its scope is the same folder or a
/// parent of it and it has every wanted action.
pub fn missing_capabilities<S: AsRef<str>>(granted: &[S], wanted: &str) -> Vec<String> {
    let split = |c: &str| -> Option<(String, String)> {
        let (scope, actions) = c.trim().rsplit_once(':')?;
        Some((scope.to_string(), actions.to_string()))
    };
    let have: Vec<(String, String)> = granted.iter().filter_map(|g| split(g.as_ref())).collect();
    wanted
        .split(',')
        .filter(|w| !w.trim().is_empty())
        .filter(|w| {
            let Some((scope, actions)) = split(w) else {
                return false;
            };
            // The sources vault counts only when named itself (VAULT.md): a wider grant doesn't
            // give a client the person's streaming sign-ins
            let exact_only = scope == pm_appdata::vault::VAULT_DIR;
            !have.iter().any(|(hs, ha)| {
                let parent =
                    !exact_only && (hs == "/" || (hs.ends_with('/') && scope.starts_with(hs.as_str())));
                (parent || *hs == scope) && actions.chars().all(|a| ha.contains(a))
            })
        })
        .map(|w| w.trim().to_string())
        .collect()
}

/// The capabilities this session was granted, as `scope:actions` strings.
pub fn session_capabilities(session: &PubkySession) -> Vec<String> {
    session
        .info()
        .capabilities()
        .iter()
        .map(|c| c.to_string())
        .collect()
}

/// Whether a homeserver error says the session lacks access to a path (a session approved for
/// fewer folders than the node now uses).
pub fn is_capability_error(msg: &str) -> bool {
    let lower = msg.to_lowercase();
    lower.contains("does not have") && lower.contains("access")
        || lower.contains("403")
        || lower.contains("forbidden")
}

/// What a controller asks for: read access to the user's public pubky.app
/// data only, enough to prove who is signing in. The node never keeps this
/// session.
pub const CONTROLLER_CAPABILITIES: &str = "/pub/pubky.app/:r";

impl NodeHomeserver {
    pub fn start_login(&self, client_id: &str) -> Result<LoginFlow, HomeserverError> {
        self.start_login_with(client_id, LOGIN_CAPABILITIES)
    }

    /// A sign-in asking for `capabilities` (see [`CONTROLLER_CAPABILITIES`]).
    pub fn start_login_with(
        &self,
        client_id: &str,
        capabilities: &str,
    ) -> Result<LoginFlow, HomeserverError> {
        let caps = capabilities
            .parse::<pubky::Capabilities>()
            .map_err(|e| HomeserverError::Transport(e.to_string()))?;
        let client_id =
            pubky::ClientId::new(client_id).map_err(|e| HomeserverError::Transport(e.to_string()))?;
        let flow = self.grant_flow(&caps, pubky::AuthFlowKind::signin(), client_id)?;
        let url = flow.authorization_url().to_string();
        Ok(LoginFlow { flow, url })
    }

    /// The pending sign-in `flow`, listening again on its relay inbox through this homeserver's
    /// client: Ring's approval waits in the inbox until it is read, so a relay poll that gave up
    /// (the app lost the network in the background) can pick it up. No grant has been sent then.
    pub fn resume_login(&self, flow: &LoginFlow) -> Result<LoginFlow, HomeserverError> {
        let state = flow
            .flow
            .save_local()
            .ok_or_else(|| HomeserverError::Transport("this sign-in cannot be resumed".into()))?;
        let resumed = pubky::PubkyGrantAuthFlow::restore(state, self.pubky.client().clone())?;
        Ok(LoginFlow {
            flow: resumed,
            url: flow.url.clone(),
        })
    }

    /// A sign-up on `homeserver` (z32) with `signup_token`: Pubky Ring creates the account there,
    /// then approves the node's [`LOGIN_CAPABILITIES`]; poll it like a sign-in.
    pub fn start_signup(
        &self,
        client_id: &str,
        homeserver: &str,
        signup_token: &str,
    ) -> Result<LoginFlow, HomeserverError> {
        let caps = LOGIN_CAPABILITIES
            .parse::<pubky::Capabilities>()
            .map_err(|e| HomeserverError::Transport(e.to_string()))?;
        let client_id =
            pubky::ClientId::new(client_id).map_err(|e| HomeserverError::Transport(e.to_string()))?;
        let hs = PublicKey::try_from(homeserver).map_err(|e| HomeserverError::Key(e.to_string()))?;
        let kind = pubky::AuthFlowKind::signup(hs, Some(signup_token.to_string()));
        let flow = self.grant_flow(&caps, kind, client_id)?;
        let url = flow.authorization_url().to_string();
        Ok(LoginFlow { flow, url })
    }
}

impl LoginFlow {
    /// The `pubkyauth://` URL for Pubky Ring (scan or paste).
    pub fn url(&self) -> &str {
        &self.url
    }

    /// One poll: `Ok(None)` while the user has not approved yet. It must not wait for anything
    /// before pubky's `try_poll_once`: the app tells a relay listener's error (returned at once)
    /// from the grant exchange's by that (pm-desktop `ring_wait::at_once`).
    pub async fn poll(&self) -> Result<Option<PubkySession>, HomeserverError> {
        Ok(self.flow.try_poll_once().await?)
    }

    /// Block until approved.
    pub async fn await_approval(self) -> Result<PubkySession, HomeserverError> {
        Ok(self.flow.await_approval().await?)
    }
}

/// The restorable secret of a session (grant or legacy cookie), for
/// `pubky.session_secret_file`.
#[allow(deprecated)]
pub async fn export_session_secret(session: &PubkySession) -> Option<String> {
    if let Some(g) = session.as_grant() {
        if let Some(s) = g.export_local_secret().await {
            return Some(s);
        }
    }
    session.as_cookie().and_then(|c| c.export_secret())
}

/// The last segment of a path (a file name, which for tags and bookmarks is the object's id).
fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

#[cfg(test)]
mod capability_tests {
    use super::*;

    #[test]
    fn an_old_session_misses_the_new_folders() {
        let old = [
            "/priv/pubky.music/:rw",
            "/pub/pubky.app/:rw",
            "/priv/pubky.app/:rw",
        ];
        let missing = missing_capabilities(&old, LOGIN_CAPABILITIES);
        assert!(missing.contains(&"/pub/social/v1/:rw".to_string()));
        assert!(missing.contains(&"/pub/pubky.music/:rw".to_string()));
        assert!(!missing.contains(&"/priv/pubky.app/:rw".to_string()));
        let full: Vec<&str> = LOGIN_CAPABILITIES.split(',').collect();
        assert!(missing_capabilities(&full, LOGIN_CAPABILITIES).is_empty());
        // Everything but the sources vault, which must be named itself (VAULT.md)
        assert_eq!(
            missing_capabilities(&["/:rw"], LOGIN_CAPABILITIES),
            vec!["/priv/pubky.music/vault/:rw".to_string()]
        );
        assert!(
            missing.contains(&"/priv/pubky.music/vault/:rw".to_string()),
            "a session from before the vault asks again"
        );
        // A session approved with the set from before the parts still covers today's set
        let before: Vec<&str> = "/priv/pubky.music/vault/:rw,/priv/pubky.music/:rw,/pub/pubky.music/:rw,/priv/pubky.app/:rw,/pub/pubky.app/:rw,/pub/social/v1/:rw,/priv/social/v1/:rw,/pub/music/v1/:rw,/priv/music/v1/:rw"
            .split(',')
            .collect();
        assert_eq!(
            missing_capabilities(&before, LOGIN_CAPABILITIES),
            Vec::<String>::new()
        );
        // Normalising the set changes nothing (no entry covers another), so a signer or a
        // homeserver that normalises can't drop the vault or anything else
        let caps: pubky::Capabilities = LOGIN_CAPABILITIES.parse().unwrap();
        assert_eq!(caps.normalize().to_string(), LOGIN_CAPABILITIES);
        let phone_caps: pubky::Capabilities = PHONE_CAPABILITIES.parse().unwrap();
        let phone_str = phone_caps.normalize().to_string();
        assert_eq!(phone_str, PHONE_CAPABILITIES);
        assert!(
            phone_str.contains("/pub/pubky.app/follows/:rw"),
            "phone mode asks for legacy follows folder"
        );
        assert!(
            !PHONE_CAPABILITIES
                .split(',')
                .any(|c| c == "/pub/pubky.app/:rw" || c == "/priv/pubky.music/:rw"),
            "phone mode never asks for whole /pub/pubky.app/ or /priv/pubky.music/"
        );
        assert_eq!(
            missing_capabilities(&["/pub/social/v1/:r"], "/pub/social/v1/:rw"),
            vec!["/pub/social/v1/:rw".to_string()],
            "read-only does not cover write"
        );
        assert!(is_capability_error(
            "Server responded with an error: 403 Forbidden - Session does not have read access to path"
        ));
        assert!(!is_capability_error("connection reset"));
    }

    /// Sign-ins and sign-ups started on a client with its own relay name that relay in the link
    /// (the signer posts there). A testnet client, so nothing here leaves the machine.
    #[tokio::test]
    async fn a_client_with_its_own_relay_names_it_in_the_link() {
        let relay = |url: &str| {
            url::Url::parse(url)
                .unwrap()
                .query_pairs()
                .find(|(k, _)| k == "relay")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default()
        };
        let local = NodeHomeserver::from_pubky_on(Pubky::testnet().unwrap(), Network::Testnet)
            .with_auth_relay(url::Url::parse("http://127.0.0.1:9/inbox").unwrap());
        let flow = local.start_login("relay-test.pubky.music").unwrap();
        assert!(
            relay(flow.url()).starts_with("http://127.0.0.1:9/inbox"),
            "{}",
            flow.url()
        );
        let hs = pubky::Keypair::random().public_key().z32();
        let flow = local
            .start_signup("relay-test.pubky.music", &hs, "AB12-CD34-EF56")
            .unwrap();
        assert!(
            relay(flow.url()).starts_with("http://127.0.0.1:9/inbox"),
            "{}",
            flow.url()
        );
    }
}

#[cfg(test)]
mod full_tests {
    use super::*;

    #[test]
    fn a_507_is_a_full_homeserver_and_nothing_else_is() {
        let server = |status: u16| {
            HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server {
                status: reqwest::StatusCode::from_u16(status).unwrap(),
                message: String::new(),
            }))
        };
        assert!(is_full(&server(507)));
        assert!(!is_full(&server(404)));
        assert!(!is_full(&server(413)));
        assert!(!is_full(&HomeserverError::Transport("reset".into())));
        assert!(server(404).is_not_found());
        assert!(!server(403).is_not_found());
        assert!(!HomeserverError::Transport("reset".into()).is_not_found());
    }

    #[test]
    fn only_a_lasting_4xx_is_refused_for_good() {
        let server = |status: u16| {
            HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server {
                status: reqwest::StatusCode::from_u16(status).unwrap(),
                message: String::new(),
            }))
        };
        assert!(refused_for_good(&server(413)));
        assert!(refused_for_good(&server(403)));
        assert!(!refused_for_good(&server(408)));
        assert!(!refused_for_good(&server(429)));
        assert!(
            !refused_for_good(&server(401)),
            "signed out: not the song's fault"
        );
        assert!(!refused_for_good(&server(507)), "full: try again later");
        assert!(!refused_for_good(&server(503)));
        assert!(!refused_for_good(&HomeserverError::Transport("reset".into())));
    }
}

#[cfg(test)]
mod listing_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn bounds(max_entries: usize, max_pages: usize, deadline_ms: u64) -> ListBounds {
        ListBounds {
            max_entries,
            max_pages,
            deadline: std::time::Duration::from_millis(deadline_ms),
            newest_first: false,
            whole: false,
            max_entry_bytes: usize::MAX,
            max_bytes: usize::MAX,
        }
    }

    /// A directory of `total` entries as a homeserver pages it (`LIST_LIMIT` a page, the cursor
    /// the last entry's URL), counting the pages asked for; `stall_from` makes that page and
    /// the later ones never answer.
    async fn list(
        total: usize,
        stall_from: usize,
        b: ListBounds,
        asked: &AtomicUsize,
    ) -> Result<Listing, HomeserverError> {
        list_within(b, "/pub/x/", |cursor| async move {
            if asked.fetch_add(1, Ordering::SeqCst) + 1 >= stall_from {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
            let from = cursor.map_or(0, |c| c.rsplit('/').next().unwrap().parse::<usize>().unwrap() + 1);
            let to = total.min(from + LIST_LIMIT as usize);
            Ok(Some(
                (from..to)
                    .map(|i| (format!("/pub/x/{i:07}"), format!("pubky://u/pub/x/{i}")))
                    .collect(),
            ))
        })
        .await
    }

    #[tokio::test]
    async fn a_directory_within_the_bounds_lists_whole() {
        let asked = AtomicUsize::new(0);
        let l = list(250, usize::MAX, bounds(10_000, 100, 5_000), &asked)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (250, true));
        assert_eq!(asked.load(Ordering::SeqCst), 3);
        assert_eq!(l.entries[249], "/pub/x/0000249");
        // Exactly full pages end with one more, empty page
        let asked = AtomicUsize::new(0);
        let l = list(200, usize::MAX, bounds(10_000, 100, 5_000), &asked)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (200, true));
        assert_eq!(asked.load(Ordering::SeqCst), 3);
        // A directory that isn't there lists as empty, complete
        let l = list_within(bounds(10, 10, 1_000), "/pub/none/", |_| async {
            Ok(None::<Page<String>>)
        })
        .await
        .unwrap();
        assert_eq!(
            l,
            Listing {
                entries: vec![],
                complete: true
            }
        );
    }

    #[tokio::test]
    async fn an_endless_directory_stops_at_the_page_cap() {
        let asked = AtomicUsize::new(0);
        let l = list(usize::MAX / 2, usize::MAX, bounds(1_000_000, 5, 5_000), &asked)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (500, false));
        assert_eq!(asked.load(Ordering::SeqCst), 5);
    }

    #[tokio::test]
    async fn an_endless_directory_stops_at_the_entry_cap() {
        // The page that crosses the cap is cut
        let asked = AtomicUsize::new(0);
        let l = list(usize::MAX / 2, usize::MAX, bounds(250, 100, 5_000), &asked)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (250, false));
        assert_eq!(asked.load(Ordering::SeqCst), 3);
        // A cap on a page edge asks for no page past it, and is not taken as the end
        let asked = AtomicUsize::new(0);
        let l = list(usize::MAX / 2, usize::MAX, bounds(200, 100, 5_000), &asked)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (200, false));
        assert_eq!(asked.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_cursor_that_doesnt_move_on_stops_the_listing() {
        let asked = AtomicUsize::new(0);
        let same_page = |_: Option<String>| async {
            asked.fetch_add(1, Ordering::SeqCst);
            Ok(Some(
                (0..LIST_LIMIT as usize)
                    .map(|i| (format!("/pub/x/{i}"), "pubky://u/pub/x/99".to_string()))
                    .collect::<Page<String>>(),
            ))
        };
        let l = list_within(bounds(10_000, 100, 5_000), "/pub/x/", same_page)
            .await
            .unwrap();
        assert!(!l.complete);
        assert_eq!(
            asked.load(Ordering::SeqCst),
            2,
            "the page after the repeated cursor is never asked for"
        );
    }

    #[tokio::test]
    async fn a_short_page_ends_the_listing_only_when_its_cursor_moved_on() {
        // A full page, then a short one past it: the end, with no page asked for after it
        let pages = |repeat: bool| {
            let asked = std::sync::Arc::new(AtomicUsize::new(0));
            let a = asked.clone();
            let page = move |cursor: Option<String>| {
                let a = a.clone();
                async move {
                    a.fetch_add(1, Ordering::SeqCst);
                    let (from, n) = if cursor.is_none() {
                        (0, LIST_LIMIT as usize)
                    } else {
                        (100, 10)
                    };
                    Ok(Some(
                        (from..from + n)
                            .map(|i| {
                                // Repeating: the short page ends on the first page's cursor again
                                let c = if repeat && i == from + n - 1 { 99 } else { i };
                                (format!("/pub/x/{i:07}"), format!("pubky://u/pub/x/{c}"))
                            })
                            .collect::<Page<String>>(),
                    ))
                }
            };
            (asked, page)
        };
        let (asked, page) = pages(false);
        let l = list_within(bounds(10_000, 100, 5_000), "/pub/x/", page)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (110, true));
        assert_eq!(asked.load(Ordering::SeqCst), 2);
        // A short page alone is the end too
        let l = list_within(bounds(10_000, 100, 5_000), "/pub/x/", |_| async {
            Ok(Some(vec![(
                "/pub/x/a".to_string(),
                "pubky://u/pub/x/a".to_string(),
            )]))
        })
        .await
        .unwrap();
        assert_eq!((l.entries.len(), l.complete), (1, true));
        // The short page ends on a cursor seen before: not the end, and a whole listing is cut
        let (asked, page) = pages(true);
        let l = list_within(bounds(10_000, 100, 5_000), "/pub/x/", page)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (110, false));
        assert_eq!(asked.load(Ordering::SeqCst), 2);
        let (_, page) = pages(true);
        let whole = ListBounds {
            whole: true,
            ..bounds(10_000, 100, 5_000)
        };
        assert!(matches!(
            list_within(whole, "/pub/x/", page).await,
            Err(HomeserverError::Cut { .. })
        ));
    }

    #[tokio::test]
    async fn a_homeserver_that_stalls_hits_the_deadline() {
        let asked = AtomicUsize::new(0);
        let started = std::time::Instant::now();
        let l = list(usize::MAX / 2, 3, bounds(10_000, 100, 400), &asked)
            .await
            .unwrap();
        assert_eq!((l.entries.len(), l.complete), (200, false));
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(asked.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_size_that_isnt_read_in_time_is_left_out() {
        // One stat never answers: its size is None, the others are read, and the whole takes
        // about one limit, not forever
        let started = std::time::Instant::now();
        let paths: Vec<String> = (0..20).map(|i| format!("/priv/f{i}")).collect();
        let got = sizes_within(paths, std::time::Duration::from_millis(200), |p| async move {
            if p == "/priv/f3" {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
            Some(p.len() as u64)
        })
        .await;
        assert_eq!(got.len(), 20);
        assert_eq!(got[3].size, None);
        assert!(got
            .iter()
            .enumerate()
            .all(|(i, f)| i == 3 || f.size == Some(f.path.len() as u64)));
        assert_eq!(got[19].path, "/priv/f19", "in order");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn a_homeserver_that_answers_no_page_in_time_is_an_error() {
        // Not "no entries": the reader says the homeserver didn't answer
        let asked = AtomicUsize::new(0);
        let started = std::time::Instant::now();
        let e = list(usize::MAX / 2, 1, bounds(10_000, 100, 300), &asked)
            .await
            .unwrap_err();
        assert!(matches!(e, HomeserverError::Timeout), "{e}");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert_eq!(asked.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_listing_that_must_be_whole_is_an_error_when_cut() {
        let asked = AtomicUsize::new(0);
        let whole = ListBounds {
            whole: true,
            ..bounds(150, 100, 5_000)
        };
        let e = list(usize::MAX / 2, usize::MAX, whole, &asked).await.unwrap_err();
        assert!(
            matches!(&e, HomeserverError::Cut { dir } if dir == "/pub/x/"),
            "{e}"
        );
        let asked = AtomicUsize::new(0);
        let l = list(120, usize::MAX, whole, &asked).await.unwrap();
        assert_eq!((l.entries.len(), l.complete), (120, true));
    }

    #[tokio::test]
    async fn long_paths_cut_a_listing_like_too_many_entries() {
        // The pages' cursors ("pubky://u/pub/x/<i>"): 1,790 bytes for the first hundred, 1,900
        // for the second, 950 for the last fifty; 4,640 in all
        let within = ListBounds {
            max_bytes: 4_640,
            ..bounds(10_000, 100, 5_000)
        };
        let asked = AtomicUsize::new(0);
        let l = list(250, usize::MAX, within, &asked).await.unwrap();
        assert_eq!((l.entries.len(), l.complete), (250, true), "exactly at the cap");
        // Under the 3,690 bytes of the first two pages: cut at the second, which is dropped
        let asked = AtomicUsize::new(0);
        let over = ListBounds {
            max_bytes: 3_000,
            ..bounds(10_000, 100, 5_000)
        };
        let l = list(250, usize::MAX, over, &asked).await.unwrap();
        assert_eq!((l.entries.len(), l.complete), (100, false));
        assert_eq!(asked.load(Ordering::SeqCst), 2, "no page asked for after the cut");
        let asked = AtomicUsize::new(0);
        let e = list(250, usize::MAX, ListBounds { whole: true, ..over }, &asked)
            .await
            .unwrap_err();
        assert!(matches!(e, HomeserverError::Cut { .. }), "{e}");
        // One entry longer than an entry may be
        let asked = AtomicUsize::new(0);
        let long = ListBounds {
            max_entry_bytes: 17,
            ..bounds(10_000, 100, 5_000)
        };
        let l = list(250, usize::MAX, long, &asked).await.unwrap();
        assert_eq!(
            (l.entries.len(), l.complete),
            (0, false),
            "the first page's cursors from 10 on are 18 bytes"
        );
        let asked = AtomicUsize::new(0);
        let e = list(250, usize::MAX, ListBounds { whole: true, ..long }, &asked)
            .await
            .unwrap_err();
        assert!(matches!(e, HomeserverError::Cut { .. }), "{e}");
        // A hostile homeserver's one page of huge paths: cut, nothing kept
        let huge = format!("/pub/x/{}", "a".repeat(64 * 1024));
        let l = list_within(
            ListBounds {
                max_entry_bytes: 2 * 1024,
                ..bounds(10_000, 100, 5_000)
            },
            "/pub/x/",
            |_| {
                let huge = huge.clone();
                async move { Ok(Some(vec![(huge.clone(), format!("pubky://u{huge}"))])) }
            },
        )
        .await
        .unwrap();
        assert_eq!((l.entries.len(), l.complete), (0, false));
    }
}

#[cfg(test)]
mod object_tests {
    use super::*;
    use std::io::{Read, Write};

    /// A server answering each connection with the next of `answers` (`(status, body, flood)`):
    /// `body` with its length said, or, when `flood` isn't 0, that many bytes of listing lines
    /// with no length said. Returns its URL and how many body bytes each answer got out.
    fn serve_lists(answers: Vec<(u16, Vec<u8>, usize)>) -> (String, std::thread::JoinHandle<Vec<usize>>) {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/priv/social/v1/posts/", server.local_addr().unwrap());
        let t = std::thread::spawn(move || {
            let mut sent_all = Vec::new();
            for (status, body, flood) in answers {
                let (mut c, _) = server.accept().unwrap();
                let mut req = [0u8; 2048];
                let _ = c.read(&mut req);
                let len = if flood == 0 {
                    format!("Content-Length: {}\r\n", body.len())
                } else {
                    String::new()
                };
                let head = format!(
                    "HTTP/1.1 {status} Fixture\r\nContent-Type: text/plain\r\n{len}Connection: close\r\n\r\n"
                );
                c.write_all(head.as_bytes()).unwrap();
                if flood == 0 {
                    let _ = c.write_all(&body);
                    sent_all.push(body.len());
                    continue;
                }
                let line: &[u8] = b"pubky://o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy/priv/social/v1/posts/0/0.json\n";
                let block: Vec<u8> = line.iter().copied().cycle().take(64 * 1024).collect();
                let mut sent = 0;
                while sent < flood {
                    match c.write(&block[..block.len().min(flood - sent)]) {
                        Ok(n) if n > 0 => sent += n,
                        _ => break,
                    }
                }
                sent_all.push(sent);
            }
            sent_all
        });
        (url, t)
    }

    /// A listener's homeserver can answer a LIST with as much as it likes: the node reads a page
    /// to its cap before parsing anything, refusing one that says it is bigger unread and giving
    /// up on one that doesn't as soon as more arrives (Kimi 285 M2). A page within the cap reads
    /// as the SDK reads it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_listing_page_is_read_to_a_cap_before_it_is_parsed() {
        const HUGE: usize = 64 * 1024 * 1024;
        let user = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        let pubky_line = format!("pubky://{user}/priv/social/v1/posts/a/1.json");
        let transport_line = format!("https://_pubky.{user}/priv/social/v1/posts/b/2.json");
        let body = format!("{pubky_line}\n\n  {transport_line}  \n").into_bytes();
        let (url, server) = serve_lists(vec![
            (200, body, 0),
            (200, Vec::new(), HUGE),
            (200, vec![b'x'; 1024], 0),
            (404, Vec::new(), 0),
            (500, Vec::new(), 0),
        ]);
        let client = reqwest::Client::new();
        let get = || client.get(&url);
        // Within the cap: each line parsed by the SDK's own functions, blank lines skipped
        let page = list_page_within(get(), 4096).await.unwrap().unwrap();
        let expected: Vec<(String, String)> = [
            pubky_line.parse::<pubky::PubkyResource>().unwrap(),
            pubky::PubkyResource::from_transport_url(&reqwest::Url::parse(&transport_line).unwrap()).unwrap(),
        ]
        .into_iter()
        .map(|e| (e.path.to_string(), e.to_pubky_url()))
        .collect();
        assert_eq!(page, expected);
        assert_eq!(page.len(), 2);
        // Over the cap, its length not said: given up as it arrives, never read whole
        let e = list_page_within(get(), 256 * 1024).await.unwrap_err();
        assert!(
            matches!(e, HomeserverError::TooLarge { max } if max == 256 * 1024),
            "{e}"
        );
        // Over the cap and saying so: refused unread
        let e = list_page_within(get(), 512).await.unwrap_err();
        assert!(matches!(e, HomeserverError::TooLarge { max: 512 }), "{e}");
        // No such folder lists as nothing; a server error stays the SDK's server error
        assert_eq!(list_page_within(get(), 4096).await.unwrap(), None);
        let e = list_page_within(get(), 4096).await.unwrap_err();
        assert!(e.is_server_error(), "{e}");
        let sent = server.join().unwrap();
        assert!(
            sent[1] < HUGE / 4,
            "the server got {} bytes of the oversized page out",
            sent[1]
        );
    }

    #[test]
    fn a_listing_url_is_built_as_the_sdk_builds_it() {
        let owner = PublicKey::try_from("o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy").unwrap();
        let cursor = "pubky://o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy/priv/x/a.json";
        let url = list_url(owner.clone(), "/priv/x/", true, true, Some(cursor)).unwrap();
        let base = pubky::PubkyResource::new(owner.clone(), "/priv/x/")
            .unwrap()
            .to_transport_url()
            .unwrap();
        assert_eq!(url.path(), base.path());
        assert_eq!(url.host_str(), base.host_str());
        let query: Vec<(String, String)> = url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(
            query,
            vec![
                ("reverse".to_string(), String::new()),
                ("shallow".to_string(), String::new()),
                ("limit".to_string(), LIST_LIMIT.to_string()),
                ("cursor".to_string(), cursor.to_string()),
            ]
        );
        let plain = list_url(owner.clone(), "/priv/x/", false, false, None).unwrap();
        assert_eq!(plain.query(), Some("limit=100"));
        assert!(
            list_url(owner, "/priv/x", false, false, None).is_err(),
            "a folder ends with /"
        );
    }

    /// A server answering each connection with the next of `bodies` (`(with_length, size,
    /// stall)`): `size` bytes, its length said or not, or after the head nothing at all for a
    /// stall. Returns its URL and how many body bytes each answer got out.
    fn serve(answers: Vec<(bool, usize, bool)>) -> (String, std::thread::JoinHandle<Vec<usize>>) {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/pub/x.json", server.local_addr().unwrap());
        let t = std::thread::spawn(move || {
            let mut sent_all = Vec::new();
            for (with_length, size, stall) in answers {
                let (mut c, _) = server.accept().unwrap();
                let mut req = [0u8; 2048];
                let _ = c.read(&mut req);
                let len = if with_length {
                    format!("Content-Length: {size}\r\n")
                } else {
                    String::new()
                };
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{len}Connection: close\r\n\r\n"
                );
                c.write_all(head.as_bytes()).unwrap();
                if stall {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    sent_all.push(0);
                    continue;
                }
                let block = vec![b' '; 64 * 1024];
                let mut sent = 0;
                while sent < size {
                    match c.write(&block[..block.len().min(size - sent)]) {
                        Ok(n) if n > 0 => sent += n,
                        _ => break,
                    }
                }
                sent_all.push(sent);
            }
            sent_all
        });
        (url, t)
    }

    /// Someone else's homeserver can answer a post read with as much as it likes: an object over
    /// [`OBJECT_MAX`] is refused unread when it says its size and given up past the cap when it
    /// doesn't, and one that stops sending is given up (security review 2026-11-02, medium 3).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_homeserver_object_is_read_to_a_cap_and_a_stall_is_given_up() {
        const HUGE: usize = 64 * 1024 * 1024;
        let (url, server) = serve(vec![
            (true, 512 * 1024, false),
            (true, HUGE, false),
            (false, HUGE, false),
            (false, 10, true),
        ]);
        let client = reqwest::Client::new();
        let get = || async { client.get(&url).send().await.unwrap() };
        let stall = std::time::Duration::from_millis(300);

        // A post as big as social v1 allows reads whole
        let ok = read_capped(get().await, OBJECT_MAX, stall).await.unwrap();
        assert_eq!(ok.len(), 512 * 1024);
        // Too big, said or not
        for _ in 0..2 {
            let e = read_capped(get().await, OBJECT_MAX, stall).await.unwrap_err();
            assert!(matches!(e, HomeserverError::TooLarge { .. }), "{e}");
        }
        // Stalled
        let started = std::time::Instant::now();
        let e = read_capped(get().await, OBJECT_MAX, stall).await.unwrap_err();
        assert!(matches!(e, HomeserverError::Timeout), "{e}");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));

        let sent = server.join().unwrap();
        assert!(
            sent[1] < HUGE / 4,
            "read {} bytes of the one that said its size",
            sent[1]
        );
        assert!(
            sent[2] < HUGE / 4,
            "read {} bytes of the one that didn't",
            sent[2]
        );
    }
}

/// The file a download is written into: a new one only, never one that is there or what a link
/// there leads to (`AlreadyExists` then, and that file is not touched).
async fn new_download_file(dest: &std::path::Path) -> std::io::Result<tokio::fs::File> {
    tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .await
}

/// Shared v1 heads listing over an abstract tree lister (`Homeserver` and sync test stand-ins).
pub async fn v1_heads_with<L, Fut>(
    root: crate::v1::Root,
    namespace: &str,
    list_tree: L,
) -> Result<(std::collections::BTreeMap<String, crate::v1::Head>, bool), HomeserverError>
where
    L: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<Listing, HomeserverError>>,
{
    let (heads, _, complete) = v1_heads_and_deleted_with(root, namespace, list_tree).await?;
    Ok((heads, complete))
}

/// Shared v1 heads + private deletion marks listing over an abstract tree lister.
pub async fn v1_heads_and_deleted_with<L, Fut>(
    root: crate::v1::Root,
    namespace: &str,
    list_tree: L,
) -> Result<
    (
        std::collections::BTreeMap<String, crate::v1::Head>,
        std::collections::HashSet<String>,
        bool,
    ),
    HomeserverError,
>
where
    L: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<Listing, HomeserverError>>,
{
    let dir = crate::v1::posts_dir(root, namespace);
    let listing = list_tree(dir).await?;
    let deleted = if root == crate::v1::Root::Priv && namespace == crate::v1::SOCIAL_NAMESPACE {
        crate::v1::deleted_marks(listing.entries.iter().cloned())
    } else {
        std::collections::HashSet::new()
    };
    Ok((crate::v1::heads(listing.entries), deleted, listing.complete))
}

/// Shared `has_public_post` check over a shallow directory lister.
pub async fn has_public_post_with<L, Fut>(post_id: &str, list_one: L) -> PublicPostState
where
    L: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<Listing, HomeserverError>>,
{
    if crate::v1::micros_of(post_id).is_none() {
        return PublicPostState::No;
    }
    let dir = format!(
        "{}{post_id}/",
        crate::v1::posts_dir(crate::v1::Root::Pub, crate::v1::SOCIAL_NAMESPACE)
    );
    let res = list_one(dir).await;
    PublicPostState::from_listing_result(res.as_ref().map(|l| (l.entries.as_slice(), l.complete)))
}

/// Bounded concurrent fetch returning every file that succeeded alongside the first non-404 error.
pub async fn fetch_partial_with<F, Fut>(
    paths: Vec<String>,
    fetch: F,
) -> (Vec<(String, Vec<u8>)>, Option<HomeserverError>)
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<u8>, HomeserverError>>,
{
    use futures_util::StreamExt;
    let results: Vec<(String, Result<Vec<u8>, HomeserverError>)> = futures_util::stream::iter(paths)
        .map(|path| {
            let fut = fetch(path.clone());
            async move { (path, fut.await) }
        })
        .buffered(FETCH_AT_ONCE)
        .collect()
        .await;
    let mut ok = Vec::with_capacity(results.len());
    let mut first_err = None;
    for (p, r) in results {
        match r {
            Ok(b) => ok.push((p, b)),
            Err(HomeserverError::Pubky(e)) if is_not_found(&e) => {}
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }
    (ok, first_err)
}

pub async fn fetch_partial_tags_with<F, Fut>(
    paths: Vec<String>,
    fetch: F,
) -> (Vec<(String, Vec<u8>)>, Vec<String>, Option<HomeserverError>)
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<u8>, HomeserverError>>,
{
    use futures_util::StreamExt;
    let results: Vec<(String, Result<Vec<u8>, HomeserverError>)> = futures_util::stream::iter(paths)
        .map(|path| {
            let fut = fetch(path.clone());
            async move { (path, fut.await) }
        })
        .buffered(FETCH_AT_ONCE)
        .collect()
        .await;
    let mut ok = Vec::with_capacity(results.len());
    let mut too_large = Vec::new();
    let mut first_err = None;
    for (p, r) in results {
        match r {
            Ok(b) => ok.push((p, b)),
            Err(HomeserverError::Pubky(e)) if is_not_found(&e) => {}
            Err(HomeserverError::TooLarge { .. }) => too_large.push(p),
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }
    (ok, too_large, first_err)
}

/// Shared known-post-filtered music tag reader used by both `Homeserver` and sync traits (`s M7`).
pub async fn read_music_tags_in_known_with<L, Lfut, G, Gfut>(
    known: &std::collections::HashSet<String>,
    app_dir: bool,
    legacy_dir: bool,
    known_posts: &std::collections::HashSet<String>,
    list_dir: L,
    get_bytes: G,
) -> Result<RemoteTags, HomeserverError>
where
    L: Fn(String) -> Lfut,
    Lfut: std::future::Future<Output = Result<Listing, HomeserverError>>,
    G: Fn(String) -> Gfut,
    Gfut: std::future::Future<Output = Result<Vec<u8>, HomeserverError>>,
{
    let mut out = RemoteTags::default();
    let listed = list_dir(crate::v1::tags_dir()).await?;
    if !listed.complete {
        out.incomplete = true;
    }
    let mut v1_paths = Vec::new();
    for p in listed.entries {
        if let Some(id) = crate::v1::tag_id_of(&p) {
            out.v1_listed_ids.insert(id.to_string());
            if !known.contains(id) {
                v1_paths.push(p);
            }
        }
    }
    let (v1_files, v1_too_large, v1_err) = fetch_partial_tags_with(v1_paths, &get_bytes).await;
    for path in v1_too_large {
        out.not_music
            .extend(crate::v1::tag_id_of(&path).map(str::to_string));
    }
    if let Some(e) = v1_err {
        out.incomplete = true;
        if out.first_error.is_none() {
            out.first_error = Some(e.to_string());
        }
    }
    for (path, bytes) in v1_files {
        match crate::v1::classify_node_tag_known(&path, &bytes, known_posts) {
            Some(crate::v1::KnownTagOutcome::Music(id, t)) => out.tags.push(RemoteTag {
                path,
                id,
                uri: t.uri,
                label: t.label,
                created_at: t.created_at,
            }),
            Some(crate::v1::KnownTagOutcome::SkippedPost { id, post_uri }) => {
                out.skipped_posts.push((id, post_uri));
            }
            Some(crate::v1::KnownTagOutcome::Other(id)) => out.not_music.push(id),
            None => out
                .not_music
                .extend(crate::v1::tag_id_of(&path).map(str::to_string)),
        }
    }
    let mut old = Vec::new();
    if app_dir {
        if let Ok(l) = list_dir(crate::schemas::TAG_DIR.to_string()).await {
            if !l.complete {
                out.incomplete = true;
            }
            old.extend(l.entries);
        }
    }
    if legacy_dir {
        let l = list_dir(crate::schemas::LEGACY_TAG_DIR.to_string()).await?;
        if !l.complete {
            out.incomplete = true;
        }
        old.extend(l.entries);
    }
    old.retain(|p| !known.contains(file_name(p)));
    let (old_files, old_too_large, old_err) = fetch_partial_tags_with(old, &get_bytes).await;
    for path in old_too_large {
        out.not_music.push(file_name(&path).to_string());
    }
    if let Some(e) = old_err {
        out.incomplete = true;
        if out.first_error.is_none() {
            out.first_error = Some(e.to_string());
        }
    }
    for (path, bytes) in old_files {
        match serde_json::from_slice::<pubky_app_specs::PubkyAppTag>(&bytes) {
            Ok(t) if pm_model::MusicUri::parse(&t.uri).is_ok() => out.tags.push(RemoteTag {
                id: file_name(&path).to_string(),
                path,
                uri: t.uri,
                label: t.label,
                created_at: t.created_at,
            }),
            Ok(_) => {}
            Err(e) => tracing::warn!(%path, error = %e, "skipping invalid tag"),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod download_file_tests {
    use super::new_download_file;

    /// A download never opens a file that is there, nor through a link there: neither is cut
    /// short, and the error says it is there.
    #[tokio::test]
    async fn a_download_never_writes_into_a_file_that_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let there = dir.path().join("1.part");
        std::fs::write(&there, b"kept").unwrap();
        let e = new_download_file(&there).await.unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&there).unwrap(), b"kept");
        #[cfg(unix)]
        {
            let elsewhere = dir.path().join("elsewhere.flac");
            std::fs::write(&elsewhere, b"a song").unwrap();
            let link = dir.path().join("2.part");
            std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
            let e = new_download_file(&link).await.unwrap_err();
            assert_eq!(e.kind(), std::io::ErrorKind::AlreadyExists);
            assert_eq!(std::fs::read(&elsewhere).unwrap(), b"a song");
        }
        let fresh = dir.path().join("3.part");
        drop(new_download_file(&fresh).await.unwrap());
        assert!(fresh.is_file());
    }
}

#[cfg(test)]
mod transient_tests {
    use super::HomeserverError;

    fn answered(code: u16) -> HomeserverError {
        HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server {
            status: pubky::StatusCode::from_u16(code).unwrap(),
            message: String::new(),
        }))
    }

    #[test]
    fn only_5xx_answers_and_transport_failures_are_transient() {
        assert!(answered(502).is_transient() && answered(502).is_server_error());
        assert!(answered(503).is_server_error());
        assert!(!answered(404).is_transient() && !answered(404).is_server_error());
        assert!(!answered(408).is_transient());
        assert!(!HomeserverError::Timeout.is_transient());
        assert!(!HomeserverError::Transport("x".into()).is_server_error());
    }

    #[tokio::test]
    async fn read_music_tags_in_known_too_large_skipped_without_error() {
        let big_id = crate::ids::timestamp_id(1_792_555_000_000_000);
        let big_path = format!("{}{big_id}.json", crate::v1::tags_dir());
        let known = std::collections::HashSet::new();
        let known_posts = std::collections::HashSet::new();
        let out = super::read_music_tags_in_known_with(
            &known,
            false,
            false,
            &known_posts,
            |dir| {
                let big_path = big_path.clone();
                async move {
                    let entries = if dir == crate::v1::tags_dir() {
                        vec![big_path]
                    } else {
                        Vec::new()
                    };
                    Ok(super::Listing {
                        entries,
                        complete: true,
                    })
                }
            },
            |_path| async {
                Err(HomeserverError::TooLarge {
                    max: super::OBJECT_MAX,
                })
            },
        )
        .await
        .unwrap();
        assert!(!out.incomplete, "TooLarge >1 MiB must not mark read incomplete");
        assert!(out.first_error.is_none(), "TooLarge >1 MiB is not a read error");
        assert!(
            out.not_music.contains(&big_id),
            "TooLarge >1 MiB recorded in not_music"
        );
    }
}
