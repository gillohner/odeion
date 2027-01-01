//! Reach a node from anywhere (ADR 0013): an iroh tunnel to its HTTP API.
//!
//! - The node runs a [`NodeTunnel`]: an iroh endpoint with its own key that accepts [`ALPN`] and pipes
//!   every bidirectional stream, byte for byte, to its HTTP listener on loopback. The API, the
//!   WebSocket and audio streams work unchanged, and the bearer token still guards every request.
//! - A controller runs a [`ClientTunnel`]: a TCP listener on `127.0.0.1:<random>` whose connections each
//!   become one stream to the node. A webview pointed at that address sees the node as if it were
//!   local.
//! - A [`LocalDoor`] is the address an app shows the node's pages at: it stays, and is asked for again
//!   at the next start, while tunnels come and go behind it. So the page keeps its origin, and with it
//!   what the webview already loaded.
//!
//! iroh dials by key, punches through NATs, and falls back to a relay. [`Route`] says which one a
//! connection uses, so the UI can say "direct" or "relayed".

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use iroh::endpoint::{presets, Connection, RecvStream, RelayMode, SendStream, VarInt};
use iroh::Endpoint;
pub use iroh::{EndpointAddr, EndpointId, RelayUrl, SecretKey};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify, OwnedSemaphorePermit, Semaphore};

/// The one protocol a node's tunnel speaks.
pub const ALPN: &[u8] = b"pubky-music/http/1";

/// Which relays an endpoint uses.
#[derive(Debug, Clone, Default)]
pub enum Relays {
    /// n0's public relays, and n0's DNS/pkarr address lookup, so a node is found by key alone.
    #[default]
    Public,
    /// A self-hosted `iroh-relay` (plus n0's address lookup).
    Custom(RelayUrl),
    /// No relays and no lookup: direct addresses only (tests, LAN).
    Off,
}

async fn bind(key: Option<SecretKey>, relays: &Relays, alpns: Vec<Vec<u8>>) -> anyhow::Result<Endpoint> {
    let builder = match relays {
        Relays::Public => Endpoint::builder(presets::N0),
        Relays::Custom(url) => {
            Endpoint::builder(presets::N0).relay_mode(RelayMode::Custom(url.clone().into()))
        }
        Relays::Off => Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled),
    };
    let builder = match key {
        Some(k) => builder.secret_key(k),
        None => builder,
    };
    Ok(builder.alpns(alpns).bind().await?)
}

/// The node's key, kept in `path` (64 hex characters, mode 600); made on first use.
pub fn load_or_create_key(path: &Path) -> anyhow::Result<SecretKey> {
    if let Ok(text) = std::fs::read_to_string(path) {
        let bytes = hex_decode(text.trim()).with_context(|| format!("{} is not a key", path.display()))?;
        return Ok(SecretKey::from_bytes(&bytes));
    }
    let key = SecretKey::generate();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let hex: String = key.to_bytes().iter().map(|b| format!("{b:02x}")).collect();
    write_private(path, &hex)?;
    Ok(key)
}

fn hex_decode(s: &str) -> anyhow::Result<[u8; 32]> {
    anyhow::ensure!(s.len() == 64 && s.is_ascii(), "expected 64 hex characters");
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16)?;
    }
    Ok(out)
}

fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(text.as_bytes())
    }
    #[cfg(not(unix))]
    std::fs::write(path, text)
}

// ---- node side ----

/// The tunnel's connections to the node now open: their own address, and the controller's key.
type Open = Arc<std::sync::Mutex<HashMap<SocketAddr, EndpointId>>>;

/// One connection's line in [`Open`], gone with it.
struct Listed(Open, SocketAddr);

impl Listed {
    fn new(open: Open, at: SocketAddr, peer: EndpointId) -> Self {
        open.lock().unwrap_or_else(|e| e.into_inner()).insert(at, peer);
        Self(open, at)
    }
}

impl Drop for Listed {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.1);
    }
}

/// Resource and timeout limits enforced by [`NodeTunnel`].
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Concurrent QUIC/TLS handshakes in flight (`accept` refuses excess before spawning).
    pub max_handshakes: usize,
    /// Maximum time a QUIC/TLS handshake may take.
    pub handshake_timeout: Duration,
    /// Concurrent established connections across all peers.
    pub max_connections: usize,
    /// Concurrent established connections per remote [`EndpointId`].
    pub max_peer_connections: usize,
    /// Concurrent proxied bidirectional streams across all connections.
    pub max_streams: usize,
    /// Concurrent proxied bidirectional streams per remote [`EndpointId`].
    pub max_peer_streams: usize,
    /// Maximum time a connection may stay open with zero active streams.
    pub idle_timeout: Duration,
    /// Maximum time a newly accepted stream may sit silent before sending its first byte.
    pub first_byte_timeout: Duration,
    /// Maximum time after the first byte for initial HTTP request headers to complete (or the
    /// target to begin answering), preventing silent 1-byte streams from holding stream slots.
    pub header_timeout: Duration,
    /// Grace time a peer's send half may stay open after the node's target closes its response.
    pub half_close_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_handshakes: 32,
            handshake_timeout: Duration::from_secs(10),
            max_connections: 64,
            max_peer_connections: 8,
            max_streams: 512,
            max_peer_streams: 128,
            idle_timeout: Duration::from_secs(60),
            first_byte_timeout: Duration::from_secs(30),
            header_timeout: Duration::from_secs(30),
            half_close_timeout: Duration::from_secs(5),
        }
    }
}

#[derive(Default)]
struct PeerUsage {
    connections: usize,
    streams: usize,
}

#[derive(Clone, Copy)]
enum PeerResource {
    Connection,
    Stream,
}

#[derive(Clone)]
struct TunnelGate {
    handshakes: Arc<Semaphore>,
    connections: Arc<Semaphore>,
    streams: Arc<Semaphore>,
    peers: Arc<std::sync::Mutex<HashMap<EndpointId, PeerUsage>>>,
    limits: Limits,
}

impl TunnelGate {
    fn new(limits: Limits) -> Self {
        Self {
            handshakes: Arc::new(Semaphore::new(limits.max_handshakes)),
            connections: Arc::new(Semaphore::new(limits.max_connections)),
            streams: Arc::new(Semaphore::new(limits.max_streams)),
            peers: Arc::new(std::sync::Mutex::new(HashMap::new())),
            limits,
        }
    }
}

struct PeerGuard {
    peers: Arc<std::sync::Mutex<HashMap<EndpointId, PeerUsage>>>,
    peer: EndpointId,
    resource: PeerResource,
}

impl PeerGuard {
    fn acquire(
        peers: &Arc<std::sync::Mutex<HashMap<EndpointId, PeerUsage>>>,
        peer: EndpointId,
        resource: PeerResource,
        max: usize,
    ) -> Option<Self> {
        let mut map = peers.lock().unwrap_or_else(|e| e.into_inner());
        let usage = map.entry(peer).or_default();
        let slot = match resource {
            PeerResource::Connection => &mut usage.connections,
            PeerResource::Stream => &mut usage.streams,
        };
        if *slot >= max {
            return None;
        }
        *slot += 1;
        Some(Self {
            peers: peers.clone(),
            peer,
            resource,
        })
    }
}

impl Drop for PeerGuard {
    fn drop(&mut self) {
        let mut map = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(usage) = map.get_mut(&self.peer) {
            let slot = match self.resource {
                PeerResource::Connection => &mut usage.connections,
                PeerResource::Stream => &mut usage.streams,
            };
            *slot -= 1;
            if usage.connections == 0 && usage.streams == 0 {
                map.remove(&self.peer);
            }
        }
    }
}

struct StreamGuard {
    _permit: OwnedSemaphorePermit,
    _peer_guard: PeerGuard,
    active: Arc<AtomicUsize>,
    zero_notify: Arc<Notify>,
}

impl StreamGuard {
    fn new(
        permit: OwnedSemaphorePermit,
        peer_guard: PeerGuard,
        active: Arc<AtomicUsize>,
        zero_notify: Arc<Notify>,
    ) -> Self {
        active.fetch_add(1, Ordering::AcqRel);
        Self {
            _permit: permit,
            _peer_guard: peer_guard,
            active,
            zero_notify,
        }
    }
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        if self.active.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.zero_notify.notify_waiters();
        }
    }
}

/// The node's end: accepts tunnel streams and pipes them to `target` (its HTTP listener).
pub struct NodeTunnel {
    endpoint: Endpoint,
    open: Open,
    task: tokio::task::JoinHandle<()>,
}

impl NodeTunnel {
    pub async fn start(key: SecretKey, relays: &Relays, target: SocketAddr) -> anyhow::Result<Self> {
        Self::start_with_limits(key, relays, target, Limits::default()).await
    }

    pub async fn start_with_limits(
        key: SecretKey,
        relays: &Relays,
        target: SocketAddr,
        limits: Limits,
    ) -> anyhow::Result<Self> {
        let endpoint = bind(Some(key), relays, vec![ALPN.to_vec()]).await?;
        let ep = endpoint.clone();
        let open = Open::default();
        let listed = open.clone();
        let gate = TunnelGate::new(limits);
        let task = tokio::spawn(async move {
            while let Some(incoming) = ep.accept().await {
                let Ok(hs_permit) = gate.handshakes.clone().try_acquire_owned() else {
                    tracing::debug!("tunnel handshake limit reached, refusing connection");
                    incoming.refuse();
                    continue;
                };
                let open = listed.clone();
                let gate = gate.clone();
                tokio::spawn(async move {
                    let _hs = hs_permit;
                    let accepting = match incoming.accept() {
                        Ok(a) => a,
                        Err(e) => return tracing::debug!("tunnel connection refused: {e}"),
                    };
                    let conn = match tokio::time::timeout(gate.limits.handshake_timeout, accepting).await {
                        Ok(Ok(c)) => c,
                        Ok(Err(e)) => return tracing::debug!("tunnel handshake failed: {e}"),
                        Err(_) => return tracing::debug!("tunnel handshake timed out"),
                    };
                    drop(_hs);
                    let peer = conn.remote_id();
                    let Ok(conn_permit) = gate.connections.clone().try_acquire_owned() else {
                        tracing::debug!(peer = %peer.fmt_short(), "tunnel global connection limit reached");
                        conn.close(VarInt::from_u32(2), b"too many connections");
                        return;
                    };
                    let Some(_peer_guard) = PeerGuard::acquire(
                        &gate.peers,
                        peer,
                        PeerResource::Connection,
                        gate.limits.max_peer_connections,
                    ) else {
                        tracing::debug!(peer = %peer.fmt_short(), "tunnel per-peer connection limit reached");
                        conn.close(VarInt::from_u32(3), b"too many peer connections");
                        return;
                    };
                    tracing::info!(peer = %peer.fmt_short(), "remote controller connected");
                    serve_connection(conn, target, open, gate.clone()).await;
                    drop(conn_permit);
                });
            }
        });
        Ok(Self { endpoint, open, task })
    }

    /// The key controllers dial.
    pub fn id(&self) -> EndpointId {
        self.endpoint.id()
    }

    /// The key of the controller whose request the node got from `from`, a connection's address as
    /// the node's listener sees it. The key is proven by the tunnel, unlike anything in the request.
    pub fn controller(&self, from: SocketAddr) -> Option<EndpointId> {
        self.open
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&from)
            .copied()
    }

    /// Addresses and relay this node is reachable on right now.
    pub fn addr(&self) -> EndpointAddr {
        self.endpoint.addr()
    }

    /// Wait until the endpoint has a relay connection (or `timeout`): it is then findable by key.
    pub async fn online(&self, timeout: Duration) -> bool {
        tokio::time::timeout(timeout, self.endpoint.online())
            .await
            .is_ok()
    }

    pub async fn close(self) {
        self.task.abort();
        self.endpoint.close().await;
    }
}

async fn serve_connection(conn: Connection, target: SocketAddr, open: Open, gate: TunnelGate) {
    let peer = conn.remote_id();
    let active_streams = Arc::new(AtomicUsize::new(0));
    let zero_notify = Arc::new(Notify::new());
    loop {
        let zero = zero_notify.notified();
        tokio::pin!(zero);
        // Enable before loading `active_streams` so a concurrent 1 -> 0 drop cannot slip
        // between the load and the select below.
        zero.as_mut().enable();
        let accepted = if active_streams.load(Ordering::Acquire) == 0 {
            tokio::select! {
                res = conn.accept_bi() => Some(res),
                _ = tokio::time::sleep(gate.limits.idle_timeout) => None,
            }
        } else {
            tokio::select! {
                res = conn.accept_bi() => Some(res),
                _ = &mut zero => continue,
            }
        };
        let Some(Ok((mut send, mut recv))) = accepted else {
            if accepted.is_none() {
                tracing::debug!(peer = %peer.fmt_short(), "tunnel idle connection closed");
                conn.close(VarInt::from_u32(1), b"idle timeout");
            }
            break;
        };
        let Ok(stream_permit) = gate.streams.clone().try_acquire_owned() else {
            tracing::debug!(peer = %peer.fmt_short(), "tunnel global stream limit reached");
            let _ = recv.stop(VarInt::from_u32(4));
            let _ = send.reset(VarInt::from_u32(4));
            continue;
        };
        let Some(peer_stream_guard) = PeerGuard::acquire(
            &gate.peers,
            peer,
            PeerResource::Stream,
            gate.limits.max_peer_streams,
        ) else {
            tracing::debug!(peer = %peer.fmt_short(), "tunnel per-peer stream limit reached");
            let _ = recv.stop(VarInt::from_u32(4));
            let _ = send.reset(VarInt::from_u32(4));
            continue;
        };
        let guard = StreamGuard::new(
            stream_permit,
            peer_stream_guard,
            active_streams.clone(),
            zero_notify.clone(),
        );
        let open = open.clone();
        let limits = gate.limits;
        tokio::spawn(async move {
            let _guard = guard;
            proxy_stream(send, recv, target, open, peer, limits).await;
        });
    }
}

async fn proxy_stream(
    mut send: SendStream,
    mut recv: RecvStream,
    target: SocketAddr,
    open: Open,
    peer: EndpointId,
    limits: Limits,
) {
    let mut buf = [0u8; 4096];
    let first = match tokio::time::timeout(limits.first_byte_timeout, recv.read(&mut buf)).await {
        Ok(Ok(None | Some(0))) => {
            let _ = send.finish();
            return;
        }
        Ok(Ok(Some(n))) => n,
        Ok(Err(e)) => {
            tracing::debug!(peer = %peer.fmt_short(), "tunnel stream read failed: {e}");
            let _ = send.reset(VarInt::from_u32(5));
            return;
        }
        Err(_) => {
            tracing::debug!(peer = %peer.fmt_short(), "tunnel stream first-byte timeout");
            let _ = recv.stop(VarInt::from_u32(5));
            let _ = send.reset(VarInt::from_u32(5));
            return;
        }
    };
    match TcpStream::connect(target).await {
        Ok(tcp) => {
            // (listed before relaying bytes: the node can look it up for every request)
            let _listed = tcp.local_addr().ok().map(|at| Listed::new(open, at, peer));
            let _ = tcp.set_nodelay(true);
            let (mut r, mut w) = tcp.into_split();
            let mut scanner = HeaderScanner::default();
            let header_done = scanner.feed(&buf[..first]);
            let phase = tokio::time::timeout(limits.header_timeout, async {
                if w.write_all(&buf[..first]).await.is_err() {
                    return HeaderPhase::Abort;
                }
                if header_done {
                    return HeaderPhase::Established;
                }
                await_request_headers(&mut r, &mut w, &mut send, &mut recv, &mut scanner).await
            })
            .await;
            match phase {
                Ok(HeaderPhase::Established) => {
                    pipe_split(r, w, send, recv, Some(limits.half_close_timeout), None).await;
                }
                Ok(HeaderPhase::UpClosed) => {
                    let _ = tokio::io::copy(&mut r, &mut send).await;
                    let _ = send.finish();
                }
                Ok(HeaderPhase::Abort) => {
                    let _ = recv.stop(VarInt::from_u32(5));
                    let _ = send.reset(VarInt::from_u32(5));
                }
                Err(_) => {
                    tracing::debug!(peer = %peer.fmt_short(), "tunnel stream header timeout");
                    let _ = recv.stop(VarInt::from_u32(5));
                    let _ = send.reset(VarInt::from_u32(5));
                }
            }
        }
        Err(e) => {
            tracing::warn!(%target, "tunnel cannot reach the node's API: {e}");
            let _ = recv.stop(VarInt::from_u32(5));
            let _ = send.reset(VarInt::from_u32(5));
        }
    }
}

/// Detects HTTP request header termination (`\r\n\r\n` or `\n\n`) across read chunks.
#[derive(Default)]
struct HeaderScanner {
    tail: [u8; 3],
    len: usize,
}

impl HeaderScanner {
    fn feed(&mut self, bytes: &[u8]) -> bool {
        for &b in bytes {
            if self.len == 3 {
                if self.tail == *b"\r\n\r" && b == b'\n' {
                    return true;
                }
                self.tail.copy_within(1.., 0);
                self.tail[2] = b;
            } else {
                self.tail[self.len] = b;
                self.len += 1;
            }
            if self.len >= 2 && self.tail[self.len - 2..self.len] == *b"\n\n" {
                return true;
            }
        }
        false
    }
}

enum HeaderPhase {
    /// Headers completed or the target already started replying; relay without header timeout.
    Established,
    /// Client half-closed its request before the target replied.
    UpClosed,
    /// Target or stream failed before headers finished.
    Abort,
}

async fn await_request_headers(
    r: &mut tokio::net::tcp::OwnedReadHalf,
    w: &mut tokio::net::tcp::OwnedWriteHalf,
    send: &mut SendStream,
    recv: &mut RecvStream,
    scanner: &mut HeaderScanner,
) -> HeaderPhase {
    let mut up_buf = [0u8; 4096];
    let mut down_buf = [0u8; 4096];
    loop {
        tokio::select! {
            res = recv.read(&mut up_buf) => match res {
                Ok(Some(0)) => continue,
                Ok(Some(n)) => {
                    let done = scanner.feed(&up_buf[..n]);
                    if w.write_all(&up_buf[..n]).await.is_err() {
                        return HeaderPhase::Abort;
                    }
                    if done {
                        return HeaderPhase::Established;
                    }
                }
                Ok(None) => {
                    let _ = w.shutdown().await;
                    return HeaderPhase::UpClosed;
                }
                Err(_) => return HeaderPhase::Abort,
            },
            res = r.read(&mut down_buf) => match res {
                // Early response or target close lets `pipe_split` handle the remainder cleanly.
                Ok(0) => return HeaderPhase::Established,
                Ok(n) => {
                    if send.write_all(&down_buf[..n]).await.is_err() {
                        return HeaderPhase::Abort;
                    }
                    return HeaderPhase::Established;
                }
                Err(_) => return HeaderPhase::Abort,
            }
        }
    }
}

async fn finish_half(fut: impl std::future::Future<Output = ()>, limit: Option<Duration>) {
    match limit {
        Some(t) => {
            let _ = tokio::time::timeout(t, fut).await;
        }
        None => fut.await,
    }
}

/// Copy both ways; once one direction finishes, optionally bound how long the other direction may
/// linger half-closed before tearing down the stream.
async fn pipe(
    tcp: TcpStream,
    send: SendStream,
    recv: RecvStream,
    after_tcp_to_quic: Option<Duration>,
    after_quic_to_tcp: Option<Duration>,
) {
    let _ = tcp.set_nodelay(true);
    let (r, w) = tcp.into_split();
    pipe_split(r, w, send, recv, after_tcp_to_quic, after_quic_to_tcp).await;
}

async fn pipe_split(
    mut r: tokio::net::tcp::OwnedReadHalf,
    mut w: tokio::net::tcp::OwnedWriteHalf,
    mut send: SendStream,
    mut recv: RecvStream,
    after_tcp_to_quic: Option<Duration>,
    after_quic_to_tcp: Option<Duration>,
) {
    let quic_to_tcp = async {
        let _ = tokio::io::copy(&mut recv, &mut w).await;
        let _ = w.shutdown().await;
    };
    let tcp_to_quic = async {
        let _ = tokio::io::copy(&mut r, &mut send).await;
        let _ = send.finish();
    };
    tokio::pin!(quic_to_tcp);
    tokio::pin!(tcp_to_quic);
    tokio::select! {
        () = &mut tcp_to_quic => finish_half(quic_to_tcp, after_tcp_to_quic).await,
        () = &mut quic_to_tcp => finish_half(tcp_to_quic, after_quic_to_tcp).await,
    }
}

// ---- controller side ----

/// How a tunnel reaches the node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Direct,
    Relayed,
}

/// The way to the node that a tunnel's connections share.
#[derive(Clone)]
struct Way {
    endpoint: Endpoint,
    conn: Arc<Mutex<Option<Connection>>>,
    node: EndpointAddr,
}

impl Way {
    async fn carry(self, tcp: TcpStream) {
        match open_stream(&self.endpoint, &self.conn, &self.node).await {
            Ok((send, recv)) => pipe(tcp, send, recv, None, None).await,
            Err(e) => tracing::warn!("cannot reach the node over the tunnel: {e:#}"),
        }
    }
}

/// The controller's end: `http://{local_addr}` is the node.
pub struct ClientTunnel {
    local: SocketAddr,
    way: Way,
    task: tokio::task::JoinHandle<()>,
}

impl ClientTunnel {
    /// Listen on `127.0.0.1:<random>` and connect to `node` (dialed by key; addresses help when known).
    pub async fn start(node: impl Into<EndpointAddr>, relays: &Relays) -> anyhow::Result<Self> {
        let node = node.into();
        let endpoint = bind(None, relays, vec![]).await?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let local = listener.local_addr()?;
        let way = Way {
            endpoint,
            conn: Arc::new(Mutex::new(None)),
            node,
        };
        let to = way.clone();
        let task = tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                tokio::spawn(to.clone().carry(tcp));
            }
        });
        Ok(Self { local, way, task })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local
    }

    /// Connect now (rather than on the first request) and say how.
    pub async fn connect(&self) -> anyhow::Result<Route> {
        let conn = connection(&self.way.endpoint, &self.way.conn, &self.way.node).await?;
        Ok(route(&conn))
    }

    /// The current route, if connected.
    pub async fn route(&self) -> Option<Route> {
        self.way
            .conn
            .lock()
            .await
            .as_ref()
            .filter(|c| c.close_reason().is_none())
            .map(route)
    }

    pub async fn close(self) {
        self.task.abort();
        self.way.endpoint.close().await;
    }
}

/// One let go of without [`ClientTunnel::close`] (a dial given up halfway, the node answered at its
/// address first) stops listening too: dropping the task's handle alone would leave it running for
/// good. The node hears that the connection is over, instead of waiting for it to time out.
impl Drop for ClientTunnel {
    fn drop(&mut self) {
        self.task.abort();
        if let (false, Ok(rt)) = (
            self.way.endpoint.is_closed(),
            tokio::runtime::Handle::try_current(),
        ) {
            let endpoint = self.way.endpoint.clone();
            rt.spawn(async move { endpoint.close().await });
        }
    }
}

/// The address on this device where a node is shown while it is reached through a tunnel. It stays
/// bound for as long as it lives, whether or not a tunnel is behind it, so nothing else on this device
/// can answer there; with no tunnel, connections are closed at once.
pub struct LocalDoor {
    local: SocketAddr,
    way: Arc<std::sync::Mutex<Option<Way>>>,
    task: tokio::task::JoinHandle<()>,
}

impl LocalDoor {
    /// At `127.0.0.1:{port}`; an error when something else has that port.
    pub async fn open_at(port: u16) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
        let local = listener.local_addr()?;
        let way: Arc<std::sync::Mutex<Option<Way>>> = Arc::default();
        let to = way.clone();
        let task = tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((tcp, _)) => {
                        let now = to.lock().unwrap_or_else(|e| e.into_inner()).clone();
                        if let Some(way) = now {
                            tokio::spawn(way.carry(tcp));
                        }
                    }
                    // (out of files, a connection gone before it was taken: the address stays ours)
                    Err(e) => {
                        tracing::debug!("the tunnel's local address: {e}");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
        });
        Ok(Self { local, way, task })
    }

    /// At `port` when it is known and free, else at a free one.
    pub async fn open(port: Option<u16>) -> std::io::Result<Self> {
        if let Some(port) = port.filter(|p| *p != 0) {
            match Self::open_at(port).await {
                Ok(door) => return Ok(door),
                Err(e) => tracing::info!(port, "the node's kept local port is taken, using another: {e}"),
            }
        }
        Self::open_at(0).await
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local
    }

    /// New connections go through `tunnel` from now on.
    pub fn lead_to(&self, tunnel: &ClientTunnel) {
        *self.way.lock().unwrap_or_else(|e| e.into_inner()) = Some(tunnel.way.clone());
    }

    /// No tunnel behind it any more.
    pub fn shut(&self) {
        self.way.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

impl Drop for LocalDoor {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn route(conn: &Connection) -> Route {
    let paths = conn.paths();
    let selected = paths.iter().find(|p| p.is_selected());
    match selected {
        Some(p) if p.is_ip() => Route::Direct,
        _ => Route::Relayed,
    }
}

async fn open_stream(
    ep: &Endpoint,
    slot: &Mutex<Option<Connection>>,
    node: &EndpointAddr,
) -> anyhow::Result<(SendStream, RecvStream)> {
    let conn = connection(ep, slot, node).await?;
    match conn.open_bi().await {
        Ok(pair) => Ok(pair),
        Err(err) => {
            {
                let mut guard = slot.lock().await;
                if guard
                    .as_ref()
                    .is_some_and(|cur| cur.stable_id() == conn.stable_id())
                {
                    *guard = None;
                }
            }
            tracing::debug!("tunnel stream failed ({err}), retrying once on fresh connection");
            let fresh = connection(ep, slot, node).await?;
            Ok(fresh.open_bi().await?)
        }
    }
}

/// The live connection, or a new one when there is none or it closed.
async fn connection(
    ep: &Endpoint,
    slot: &Mutex<Option<Connection>>,
    node: &EndpointAddr,
) -> anyhow::Result<Connection> {
    let mut slot = slot.lock().await;
    if let Some(c) = slot.as_ref() {
        if c.close_reason().is_none() {
            return Ok(c.clone());
        }
    }
    let c = tokio::time::timeout(Duration::from_secs(15), ep.connect(node.clone(), ALPN))
        .await
        .context("timed out")??;
    *slot = Some(c.clone());
    Ok(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn echo_target() -> (SocketAddr, Arc<AtomicUsize>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                hits_c.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let (mut r, mut w) = sock.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        (addr, hits)
    }

    async fn dial(key: SecretKey, node: &NodeTunnel) -> (Endpoint, anyhow::Result<Connection>) {
        let ep = bind(Some(key), &Relays::Off, vec![]).await.unwrap();
        let res = tokio::time::timeout(Duration::from_secs(3), ep.connect(node.addr(), ALPN))
            .await
            .map_err(|_| anyhow::anyhow!("connect timed out"))
            .and_then(|r| r.map_err(anyhow::Error::from));
        (ep, res)
    }

    async fn assert_echo(conn: &Connection, msg: &[u8]) {
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(msg).await.unwrap();
        send.finish().unwrap();
        let out = tokio::time::timeout(Duration::from_secs(2), recv.read_to_end(1024))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(out, msg);
    }

    #[tokio::test]
    async fn idle_connection_closes_after_timeout_and_allows_reconnect() {
        let (target, _) = echo_target().await;
        let limits = Limits {
            idle_timeout: Duration::from_millis(80),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let (ep1, conn1) = dial(SecretKey::generate(), &node).await;
        let conn1 = conn1.unwrap();
        assert_echo(&conn1, b"hello").await;
        tokio::time::timeout(Duration::from_secs(2), conn1.closed())
            .await
            .expect("idle connection should close after timeout");

        let (ep2, conn2) = dial(SecretKey::generate(), &node).await;
        let conn2 = conn2.unwrap();
        assert_echo(&conn2, b"again").await;
        ep2.close().await;
        ep1.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn long_active_stream_survives_past_idle_timeout() {
        let (target, _) = echo_target().await;
        let limits = Limits {
            idle_timeout: Duration::from_millis(60),
            first_byte_timeout: Duration::from_millis(200),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let (ep, conn) = dial(SecretKey::generate(), &node).await;
        let conn = conn.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(b"part1-").await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            conn.close_reason().is_none(),
            "active stream kept connection open"
        );
        send.write_all(b"part2").await.unwrap();
        send.finish().unwrap();
        let out = tokio::time::timeout(Duration::from_secs(2), recv.read_to_end(1024))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(out, b"part1-part2");
        ep.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn silent_stream_closes_without_connecting_to_target() {
        let (target, hits) = echo_target().await;
        let limits = Limits {
            first_byte_timeout: Duration::from_millis(80),
            idle_timeout: Duration::from_secs(10),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let (ep, conn) = dial(SecretKey::generate(), &node).await;
        let conn = conn.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        // `finish()` sends an empty STREAM frame (0 bytes) so the server accepts the stream
        // without receiving any payload bytes.
        send.finish().unwrap();
        let res = tokio::time::timeout(Duration::from_secs(2), recv.read_to_end(64))
            .await
            .expect("empty stream must close promptly");
        assert!(res.is_err() || res.unwrap().is_empty());
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "must not connect to target before first byte"
        );
        ep.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn per_peer_cap_leaves_room_for_other_peers_and_recovers() {
        let (target, _) = echo_target().await;
        let limits = Limits {
            max_connections: 8,
            max_peer_connections: 2,
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let key_a = SecretKey::generate();
        let (ep_a1, c1) = dial(key_a.clone(), &node).await;
        let (ep_a2, c2) = dial(key_a.clone(), &node).await;
        let c1 = c1.unwrap();
        let c2 = c2.unwrap();

        let (ep_a3, c3) = dial(key_a.clone(), &node).await;
        if let Ok(c3) = c3 {
            tokio::time::timeout(Duration::from_secs(2), c3.closed())
                .await
                .expect("excess peer connection should close");
        }

        // Another household device still gets through.
        let (ep_b, c_b) = dial(SecretKey::generate(), &node).await;
        let c_b = c_b.unwrap();
        assert_echo(&c_b, b"peer-b").await;

        // Dropping one of A's connections frees A's slot.
        c1.close(VarInt::from_u32(0), b"bye");
        ep_a1.close().await;
        let (ep_a4, mut c4) = dial(key_a.clone(), &node).await;
        // Wait briefly for server drop cleanup if the first retry raced closing c1.
        if c4.is_err() {
            tokio::time::sleep(Duration::from_millis(50)).await;
            ep_a4.close().await;
            let (ep_retry, c_retry) = dial(key_a, &node).await;
            c4 = c_retry;
            assert_echo(c4.as_ref().unwrap(), b"recovered").await;
            ep_retry.close().await;
        } else {
            assert_echo(c4.as_ref().unwrap(), b"recovered").await;
            ep_a4.close().await;
        }

        ep_b.close().await;
        ep_a3.close().await;
        drop(c2);
        ep_a2.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn global_connection_and_stream_caps_reject_excess_and_recover() {
        let (target, _) = echo_target().await;
        let limits = Limits {
            max_connections: 2,
            max_peer_connections: 4,
            max_streams: 2,
            idle_timeout: Duration::from_secs(10),
            first_byte_timeout: Duration::from_secs(10),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let (ep1, c1) = dial(SecretKey::generate(), &node).await;
        let (ep2, c2) = dial(SecretKey::generate(), &node).await;
        let c1 = c1.unwrap();
        let c2 = c2.unwrap();

        // 3rd connection exceeds global max_connections=2.
        let (ep3, c3) = dial(SecretKey::generate(), &node).await;
        if let Ok(c3) = c3 {
            tokio::time::timeout(Duration::from_secs(2), c3.closed())
                .await
                .expect("3rd global connection should close");
        }
        ep3.close().await;

        // Global max_streams=2 across c1 and c2: hold 2 active streams, 3rd stream fails.
        let (mut s1, r1) = c1.open_bi().await.unwrap();
        s1.write_all(b"one").await.unwrap();
        let (mut s2, r2) = c2.open_bi().await.unwrap();
        s2.write_all(b"two").await.unwrap();

        // Ensure server has accepted both active streams before testing the 3rd.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let (mut s3, mut r3) = c1.open_bi().await.unwrap();
        let _ = s3.write_all(b"three").await;
        let _ = s3.finish();
        let rejected = tokio::time::timeout(Duration::from_secs(2), r3.read_to_end(64))
            .await
            .expect("3rd global stream must be rejected");
        assert!(rejected.is_err() || rejected.unwrap().is_empty());

        // Finishing one active stream lets another proceed.
        drop(s1);
        drop(r1);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_echo(&c2, b"slot-free").await;

        // Closing c1 frees a global connection slot for a new peer.
        c1.close(VarInt::from_u32(0), b"bye");
        ep1.close().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let (ep4, c4) = dial(SecretKey::generate(), &node).await;
        assert_echo(&c4.unwrap(), b"conn-free").await;

        drop(s2);
        drop(r2);
        ep4.close().await;
        ep2.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn half_closed_stream_releases_slot_and_allows_idle_close() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let target = listener.local_addr().unwrap();
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 64];
                    let _ = sock.read(&mut buf).await;
                    let _ = sock
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                        .await;
                    // Close server TCP connection without waiting for client FIN.
                });
            }
        });

        let limits = Limits {
            max_streams: 1,
            idle_timeout: Duration::from_millis(80),
            half_close_timeout: Duration::from_millis(80),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let (ep, conn) = dial(SecretKey::generate(), &node).await;
        let conn = conn.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
        // Deliberately leave `send` open (no finish()) after target closes TCP.
        let body = tokio::time::timeout(Duration::from_secs(2), recv.read_to_end(1024))
            .await
            .unwrap()
            .unwrap();
        assert!(body.ends_with(b"ok"));

        // `StreamGuard` must release after `half_close_timeout`, letting `idle_timeout` close
        // the connection even though `send` stays un-finished.
        tokio::time::timeout(Duration::from_secs(2), conn.closed())
            .await
            .expect("half-closed stream must not leak StreamGuard or bypass idle_timeout");

        drop(send);
        ep.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn per_peer_stream_cap_leaves_room_for_other_peers() {
        let (target, _) = echo_target().await;
        let limits = Limits {
            max_streams: 8,
            max_peer_streams: 2,
            idle_timeout: Duration::from_secs(10),
            first_byte_timeout: Duration::from_secs(10),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let key_a = SecretKey::generate();
        let (ep_a1, c_a1) = dial(key_a.clone(), &node).await;
        let (ep_a2, c_a2) = dial(key_a, &node).await;
        let c_a1 = c_a1.unwrap();
        let c_a2 = c_a2.unwrap();
        let (mut s1, _r1) = c_a1.open_bi().await.unwrap();
        s1.write_all(b"a1").await.unwrap();
        let (mut s2, _r2) = c_a2.open_bi().await.unwrap();
        s2.write_all(b"a2").await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;

        let (mut s3, mut r3) = c_a1.open_bi().await.unwrap();
        let _ = s3.write_all(b"a3").await;
        let _ = s3.finish();
        let rejected = tokio::time::timeout(Duration::from_secs(2), r3.read_to_end(64))
            .await
            .expect("3rd stream for peer A should be rejected");
        assert!(rejected.is_err() || rejected.unwrap().is_empty());

        // Peer B still has stream headroom.
        let (ep_b, c_b) = dial(SecretKey::generate(), &node).await;
        assert_echo(&c_b.unwrap(), b"peer-b-ok").await;

        ep_b.close().await;
        drop(s1);
        drop(s2);
        ep_a1.close().await;
        ep_a2.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn client_tunnel_retries_after_server_idle_close_and_updates_route() {
        let (target, _) = echo_target().await;
        let limits = Limits {
            idle_timeout: Duration::from_millis(80),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();
        let client = ClientTunnel::start(node.addr(), &Relays::Off).await.unwrap();
        assert!(client.connect().await.is_ok());
        assert!(client.route().await.is_some());

        // Wait past node's idle timeout so server closes the cached connection.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            client.route().await.is_none(),
            "closed connection must not report a route"
        );

        let mut tcp = TcpStream::connect(client.local_addr()).await.unwrap();
        tcp.write_all(b"hello-after-idle").await.unwrap();
        tcp.shutdown().await.unwrap();
        let mut out = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut tcp, &mut out)
            .await
            .unwrap();
        assert_eq!(out, b"hello-after-idle");
        assert!(client.route().await.is_some());

        client.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn one_byte_silent_streams_release_slots_and_allow_idle_close() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let target = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 256];
                    loop {
                        match sock.read(&mut chunk).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                buf.extend_from_slice(&chunk[..n]);
                                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                    let _ = sock
                                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                                        .await;
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let limits = Limits {
            max_streams: 2,
            max_peer_streams: 2,
            first_byte_timeout: Duration::from_millis(80),
            header_timeout: Duration::from_millis(120),
            idle_timeout: Duration::from_millis(120),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let (ep, conn) = dial(SecretKey::generate(), &node).await;
        let conn = conn.unwrap();

        // Hold both stream slots open with a 1-byte partial HTTP request that never finishes headers.
        let (mut s1, mut r1) = conn.open_bi().await.unwrap();
        s1.write_all(b"G").await.unwrap();
        let (mut s2, mut r2) = conn.open_bi().await.unwrap();
        s2.write_all(b"G").await.unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;

        let (mut s3, mut r3) = conn.open_bi().await.unwrap();
        let _ = s3.write_all(b"GET / HTTP/1.1\r\n\r\n").await;
        let _ = s3.finish();
        let rejected = tokio::time::timeout(Duration::from_secs(2), r3.read_to_end(64))
            .await
            .expect("3rd stream must be rejected while 1-byte streams hold slots");
        assert!(rejected.is_err() || rejected.unwrap().is_empty());

        // Header timeout reclaims both 1-byte silent streams without waiting for peer finish.
        let res1 = tokio::time::timeout(Duration::from_secs(2), r1.read_to_end(64))
            .await
            .expect("1-byte silent stream must close on header timeout");
        let res2 = tokio::time::timeout(Duration::from_secs(2), r2.read_to_end(64))
            .await
            .expect("second 1-byte silent stream must close on header timeout");
        assert!(res1.is_err() || res1.unwrap().is_empty());
        assert!(res2.is_err() || res2.unwrap().is_empty());

        // Now that active_streams returned to zero, idle_timeout closes the idle connection.
        tokio::time::timeout(Duration::from_secs(2), conn.closed())
            .await
            .expect("connection must become idle-closable once silent header streams close");

        // Fresh peer can complete a real HTTP request through reclaimed slots.
        let (ep2, conn2) = dial(SecretKey::generate(), &node).await;
        let (mut s_ok, mut r_ok) = conn2.unwrap().open_bi().await.unwrap();
        s_ok.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let ok = tokio::time::timeout(Duration::from_secs(2), r_ok.read_to_end(256))
            .await
            .unwrap()
            .unwrap();
        assert!(ok.ends_with(b"ok"));

        drop(s1);
        drop(s2);
        ep2.close().await;
        ep.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn completed_headers_allow_delayed_response_and_long_websocket() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let target = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 256];
                    loop {
                        let Ok(n) = sock.read(&mut chunk).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    // Wait longer than `header_timeout` before answering, then echo duplex frames.
                    tokio::time::sleep(Duration::from_millis(160)).await;
                    let _ = sock.write_all(b"HTTP/1.1 101 Switching Protocols\r\n\r\n").await;
                    tokio::time::sleep(Duration::from_millis(160)).await;
                    let mut ping = [0u8; 4];
                    if sock.read_exact(&mut ping).await.is_ok() {
                        let _ = sock.write_all(b"pong").await;
                    }
                });
            }
        });

        let limits = Limits {
            first_byte_timeout: Duration::from_millis(60),
            header_timeout: Duration::from_millis(60),
            idle_timeout: Duration::from_millis(60),
            ..Default::default()
        };
        let node = NodeTunnel::start_with_limits(SecretKey::generate(), &Relays::Off, target, limits)
            .await
            .unwrap();

        let (ep, conn) = dial(SecretKey::generate(), &node).await;
        let conn = conn.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(b"GET /v1/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();

        let mut hdr = [0u8; 36];
        tokio::time::timeout(Duration::from_secs(2), recv.read_exact(&mut hdr))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&hdr, b"HTTP/1.1 101 Switching Protocols\r\n\r\n");

        send.write_all(b"ping").await.unwrap();
        let mut pong = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(2), recv.read_exact(&mut pong))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&pong, b"pong");

        send.finish().unwrap();
        ep.close().await;
        node.close().await;
    }

    #[tokio::test]
    async fn client_tunnel_half_closed_request_outlasts_five_seconds() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let target = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    let _ = sock.read_to_end(&mut req).await;
                    // Outlast the previous 5s half-close regression before answering.
                    tokio::time::sleep(Duration::from_millis(5200)).await;
                    let _ = sock
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nlong-ok")
                        .await;
                });
            }
        });

        let node = NodeTunnel::start(SecretKey::generate(), &Relays::Off, target)
            .await
            .unwrap();
        let client = ClientTunnel::start(node.addr(), &Relays::Off).await.unwrap();

        let mut tcp = TcpStream::connect(client.local_addr()).await.unwrap();
        tcp.write_all(b"GET /audio.flac HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        tcp.shutdown().await.unwrap();

        let mut resp = Vec::new();
        tokio::time::timeout(Duration::from_secs(8), tcp.read_to_end(&mut resp))
            .await
            .expect("response after 5.2s must arrive on half-closed request")
            .unwrap();
        assert!(resp.ends_with(b"long-ok"));

        client.close().await;
        node.close().await;
    }

    /// What `at` answers to `msg` through an echoing node; `None` when the connection is just closed.
    async fn echoed(at: SocketAddr, msg: &[u8]) -> Option<Vec<u8>> {
        let mut tcp = TcpStream::connect(at).await.expect("something listens there");
        let read = async {
            tcp.write_all(msg).await.ok()?;
            tcp.shutdown().await.ok()?;
            let mut out = Vec::new();
            tcp.read_to_end(&mut out).await.ok()?;
            (!out.is_empty()).then_some(out)
        };
        tokio::time::timeout(Duration::from_secs(5), read)
            .await
            .expect("answered or closed")
    }

    /// The local address stays the same while tunnels come and go behind it, and is this app's the
    /// whole time: nothing else can take it, also while there is no tunnel.
    #[tokio::test]
    async fn the_local_door_keeps_its_address_while_tunnels_change() {
        let (target, _) = echo_target().await;
        let node = NodeTunnel::start(SecretKey::generate(), &Relays::Off, target)
            .await
            .unwrap();
        let door = LocalDoor::open(None).await.unwrap();
        let at = door.local_addr();
        assert_eq!(echoed(at, b"no tunnel yet").await, None);
        assert!(TcpListener::bind(at).await.is_err(), "held with no tunnel");

        let first = ClientTunnel::start(node.addr(), &Relays::Off).await.unwrap();
        door.lead_to(&first);
        assert_eq!(echoed(at, b"first").await.as_deref(), Some(&b"first"[..]));

        let second = ClientTunnel::start(node.addr(), &Relays::Off).await.unwrap();
        door.lead_to(&second);
        first.close().await;
        assert_eq!(echoed(at, b"second").await.as_deref(), Some(&b"second"[..]));

        door.shut();
        drop(second);
        assert_eq!(echoed(at, b"gone").await, None);
        assert!(TcpListener::bind(at).await.is_err(), "still held");
        node.close().await;
    }

    /// The kept port is asked for again; one that something else has is left to it, and the node is
    /// shown at a free one.
    #[tokio::test]
    async fn a_kept_port_is_used_again_and_a_taken_one_is_not() {
        let theirs = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let taken = theirs.local_addr().unwrap().port();
        assert!(LocalDoor::open_at(taken).await.is_err());
        let door = LocalDoor::open(Some(taken)).await.unwrap();
        let port = door.local_addr().port();
        assert_ne!(port, taken);
        assert!(door.local_addr().ip().is_loopback());

        // The next start
        drop(door);
        let again = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match LocalDoor::open_at(port).await {
                    Ok(door) => return door,
                    Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
                }
            }
        })
        .await
        .expect("a door let go of gives its port back");
        assert_eq!(again.local_addr().port(), port);
    }

    /// A tunnel let go of without closing it (the node answered at its address first) leaves nothing,
    /// also with a request still open through it: its address is free, and the node hears that the
    /// connection ended instead of waiting for it to time out.
    #[tokio::test]
    async fn a_dropped_tunnel_leaves_no_listener_and_no_connection() {
        let node = bind(Some(SecretKey::generate()), &Relays::Off, vec![ALPN.to_vec()])
            .await
            .unwrap();
        let client = ClientTunnel::start(node.addr(), &Relays::Off).await.unwrap();
        let at = client.local_addr();
        let (gone, mut ended) = tokio::sync::oneshot::channel();
        let (asked, got) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let conn = node.accept().await.unwrap().await.unwrap();
            let (_send, mut recv) = conn.accept_bi().await.unwrap();
            let mut first = [0u8; 3];
            recv.read_exact(&mut first).await.unwrap();
            let _ = asked.send(());
            let _ = gone.send(conn.closed().await);
            node.close().await;
        });
        let mut open = TcpStream::connect(at).await.unwrap();
        open.write_all(b"GET").await.unwrap();
        got.await.unwrap();

        drop(client);
        let why = tokio::time::timeout(Duration::from_secs(5), &mut ended)
            .await
            .expect("the node hears it within 5 s")
            .unwrap();
        assert!(
            matches!(why, iroh::endpoint::ConnectionError::ApplicationClosed(_)),
            "closed, not lost: {why:?}"
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while TcpStream::connect(at).await.is_ok() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("nothing listens there any more");
    }
}
