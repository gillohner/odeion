//! Helpers shared by OpenSubsonic, Jellyfin, and Plex: local-only plain `http://` validation,
//! cross-origin-redirect-safe HTTP clients, capped JSON reads, and secret redaction.

use crate::SourceError;
use reqwest::{redirect, Client, Url};
use serde::de::DeserializeOwned;
use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;

/// Live gate invoked before every HTTP connection, DNS lookup, and redirect hop.
pub type NetworkGate = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

/// Tower connector layer that refuses opening new TCP connections (for hostnames or raw IP
/// literals alike) whenever `gate` reports that the network is untrusted or has changed.
#[derive(Clone)]
pub struct GateConnectorLayer {
    gate: NetworkGate,
}

impl GateConnectorLayer {
    pub fn new(gate: NetworkGate) -> Self {
        Self { gate }
    }
}

impl<S> tower::Layer<S> for GateConnectorLayer {
    type Service = GateConnectorService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        GateConnectorService {
            inner,
            gate: self.gate.clone(),
        }
    }
}

#[derive(Clone)]
pub struct GateConnectorService<S> {
    inner: S,
    gate: NetworkGate,
}

fn gate_io_err(reason: String) -> Box<dyn std::error::Error + Send + Sync> {
    Box::new(std::io::Error::new(std::io::ErrorKind::PermissionDenied, reason))
}

impl<S, Req> tower::Service<Req> for GateConnectorService<S>
where
    S: tower::Service<Req> + Clone + Send + Sync + 'static,
    S::Response: Send + 'static,
    S::Error: From<Box<dyn std::error::Error + Send + Sync>> + Send + 'static,
    S::Future: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: Req) -> Self::Future {
        let gate = self.gate.clone();
        if let Err(reason) = (gate)() {
            return Box::pin(std::future::ready(Err(S::Error::from(gate_io_err(reason)))));
        }
        let fut = self.inner.call(req);
        Box::pin(async move {
            let conn = fut.await?;
            if let Err(reason) = (gate)() {
                drop(conn);
                return Err(S::Error::from(gate_io_err(reason)));
            }
            Ok(conn)
        })
    }
}

/// JSON size caps per operation class for personal media servers.
pub const CAP_SMALL: usize = 512 * 1024;
pub const CAP_LIST: usize = 2 * 1024 * 1024;
pub const CAP_COLLECTION: usize = 4 * 1024 * 1024;
/// Default list-sized cap for media server JSON responses.
pub const MEDIA_SERVER_MAX: usize = CAP_LIST;
const TIMEOUT: Duration = Duration::from_secs(20);

/// Whether an IP address is on this machine or a local/private network.
pub fn is_local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                // RFC 6598 shared address space (Tailscale / CGNAT)
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_local_ip(IpAddr::V4(v4));
            }
            v6.is_loopback()
                || v6.is_unicast_link_local()
                // ULA fc00::/7
                || (v6.segments()[0] & 0xfe00) == 0xfc00
        }
    }
}

/// Whether `url` uses plain `http://` targeting a non-loopback host (traffic crosses a network).
pub fn is_plain_network_http(url: &str) -> bool {
    let Ok(u) = Url::parse(url.trim()) else {
        return false;
    };
    if u.scheme() != "http" {
        return false;
    }
    match u.host_str() {
        Some(h) => {
            let bare = h
                .trim_start_matches('[')
                .trim_end_matches(']')
                .trim_end_matches('.')
                .to_ascii_lowercase();
            if bare == "localhost" {
                return false;
            }
            match bare.parse::<IpAddr>() {
                Ok(ip) => !ip.is_loopback(),
                Err(_) => true,
            }
        }
        None => true,
    }
}

/// Whether a host name or IP literal addresses the local machine or local network.
pub fn is_local_host(host: &str) -> bool {
    let bare = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if bare.is_empty() {
        return false;
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return is_local_ip(ip);
    }
    // Single-label hostnames (`localhost`, `nas`, `jellyfin`) and reserved local suffixes stay on LAN.
    if !bare.contains('.') {
        return true;
    }
    matches!(
        bare.rsplit('.').next(),
        Some("localhost" | "local" | "lan" | "home" | "internal")
    ) || bare == "home.arpa"
        || bare.ends_with(".home.arpa")
}

/// Whether `url` points at a local, private, loopback, link-local, or embedded non-public IP
/// (used to keep third-party shared Plex servers off internal/non-public targets).
pub fn is_loopback_or_link_local(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return true;
    };
    let Some(host) = parsed.host_str() else {
        return true;
    };
    let bare = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if is_local_host(&bare) {
        return true;
    }
    bare.parse::<IpAddr>()
        .is_ok_and(|ip| !pm_model::net::is_public_ip(ip))
}

/// Validates and normalizes a personal media server URL.
///
/// Remote servers must use `https://`; plain `http://` is accepted only for local addresses.
pub fn clean_server_url(raw: &str, trim_rest: bool) -> Result<String, SourceError> {
    let mut trimmed = raw.trim().trim_end_matches('/');
    if trim_rest {
        trimmed = trimmed.trim_end_matches("/rest").trim_end_matches('/');
    }
    if trimmed.chars().any(char::is_control) {
        return Err(SourceError::bad_request(
            "the server address contains invalid control characters",
        ));
    }
    if let Some((_, rest)) = trimmed.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.contains('@') {
            return Err(SourceError::bad_request(
                "put only the server address in the address field, without user, query or fragment",
            ));
        }
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| SourceError::bad_request("the server address must be an http(s) URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(SourceError::bad_request(
            "the server address must be an http(s) URL",
        ));
    }
    let Some(host) = parsed.host_str() else {
        return Err(SourceError::bad_request("the server address must include a host"));
    };
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(SourceError::bad_request(
            "put only the server address in the address field, without user, query or fragment",
        ));
    }
    if parsed.scheme() == "http" && !is_local_host(host) {
        return Err(SourceError::bad_request(
            "Use https:// for remote servers so your address and sign-in stay encrypted; plain http:// is only allowed for local addresses (localhost, .local, or a private network address).",
        ));
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

fn origin_key(u: &Url) -> (&str, Option<&str>, Option<u16>) {
    (u.scheme(), u.host_str(), u.port_or_known_default())
}

/// Redirect policy that follows up to 5 hops only on the exact same origin (never downgrading or
/// leaking credentials to another host) and checks an optional live network gate before each hop.
pub fn same_origin_redirect_policy_with_gate(gate: Option<NetworkGate>) -> redirect::Policy {
    redirect::Policy::custom(move |attempt| {
        if let Some(g) = &gate {
            if let Err(reason) = g() {
                return attempt.error(reason);
            }
        }
        if attempt.previous().len() >= 5 {
            return attempt.error("too many redirects");
        }
        let Some(first) = attempt.previous().first() else {
            return attempt.stop();
        };
        if origin_key(first) == origin_key(attempt.url()) {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

/// Redirect policy that follows up to 5 hops only on the exact same origin (never downgrading or
/// leaking credentials to another host).
pub fn same_origin_redirect_policy() -> redirect::Policy {
    same_origin_redirect_policy_with_gate(None)
}

/// DNS resolver for plain `http://` personal media servers: accepts only local/private IPs at
/// connect time so roaming onto public/enterprise Wi-Fi never leaks cleartext credentials.
#[derive(Default)]
pub struct LocalOnlyResolver {
    gate: Option<NetworkGate>,
}

impl LocalOnlyResolver {
    pub fn with_gate(gate: NetworkGate) -> Self {
        Self { gate: Some(gate) }
    }

    /// Filters resolved socket addresses to local/private IPs only.
    pub fn filter_addrs(addrs: impl IntoIterator<Item = std::net::SocketAddr>) -> Vec<std::net::SocketAddr> {
        addrs.into_iter().filter(|a| is_local_ip(a.ip())).collect()
    }
}

impl reqwest::dns::Resolve for LocalOnlyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        let gate = self.gate.clone();
        Box::pin(async move {
            if let Some(ref g) = gate {
                if let Err(reason) = g() {
                    return Err(reason.into());
                }
            }
            let found: Vec<std::net::SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            if let Some(ref g) = gate {
                if let Err(reason) = g() {
                    return Err(reason.into());
                }
            }
            let ok = Self::filter_addrs(found);
            if ok.is_empty() {
                return Err(
                    format!("{host} does not resolve to a local network address for plain http://").into(),
                );
            }
            Ok(Box::new(ok.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Pooled HTTP client for HTTPS media servers (10 s connect, 20 s timeout, same-origin redirects only).
pub fn async_client() -> Client {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(TIMEOUT)
                .redirect(same_origin_redirect_policy())
                .build()
                .expect("media server async client")
        })
        .clone()
}

/// Pooled HTTP client for plain `http://` LAN media servers (no proxy, local-only DNS, same-origin redirects).
pub fn local_async_client() -> Client {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(TIMEOUT)
                .no_proxy()
                .dns_resolver(std::sync::Arc::new(LocalOnlyResolver::default()))
                .redirect(same_origin_redirect_policy())
                .build()
                .expect("media server local async client")
        })
        .clone()
}

/// Builds a plain-`http://` async client bound to a live [`NetworkGate`] with idle pooling
/// disabled so roaming/network transitions never reuse a socket or open a connection/redirect.
pub fn local_async_client_with_gate(gate: NetworkGate) -> Client {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(TIMEOUT)
        .no_proxy()
        .pool_max_idle_per_host(0)
        .dns_resolver(std::sync::Arc::new(LocalOnlyResolver::with_gate(gate.clone())))
        .redirect(same_origin_redirect_policy_with_gate(Some(gate.clone())))
        .connector_layer(GateConnectorLayer::new(gate))
        .build()
        .expect("gated media server async client")
}

/// Builds a plain-`http://` blocking client bound to a live [`NetworkGate`] with idle pooling
/// disabled so streaming/download retries never reuse a socket or connect after roaming.
pub fn local_blocking_client_with_gate(gate: NetworkGate, timeout: Duration) -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .tcp_keepalive(Duration::from_secs(30))
        .no_proxy()
        .pool_max_idle_per_host(0)
        .dns_resolver(std::sync::Arc::new(LocalOnlyResolver::with_gate(gate.clone())))
        .redirect(same_origin_redirect_policy_with_gate(Some(gate.clone())))
        .connector_layer(GateConnectorLayer::new(gate))
        .build()
        .expect("gated media server blocking client")
}

/// Selects the appropriate pooled async client for an owner's media server URL.
pub fn async_client_for(url: &str) -> Client {
    if url.starts_with("http://") {
        local_async_client()
    } else {
        async_client()
    }
}

/// Blocking HTTP client for HTTPS media servers (10 s connect, 20 s timeout, same-origin redirects only).
pub fn blocking_client() -> reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(TIMEOUT)
                .redirect(same_origin_redirect_policy())
                .build()
                .expect("media server blocking client")
        })
        .clone()
}

/// Blocking HTTP client for plain `http://` LAN media servers (no proxy, local-only DNS, same-origin redirects).
pub fn local_blocking_client() -> reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .timeout(TIMEOUT)
                .no_proxy()
                .dns_resolver(std::sync::Arc::new(LocalOnlyResolver::default()))
                .redirect(same_origin_redirect_policy())
                .build()
                .expect("media server local blocking client")
        })
        .clone()
}

/// Reads and parses a JSON response capped at `max` bytes.
pub async fn capped_json_with<T: DeserializeOwned>(resp: reqwest::Response, max: usize) -> Result<T, String> {
    let bytes = crate::capped::bytes(resp, max).await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| format!("bad JSON from server: {e}"))
}

/// Small JSON cap (512 KiB) for auth/ping/identity/single-item endpoints.
pub async fn capped_json_small<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, String> {
    capped_json_with(resp, CAP_SMALL).await
}

/// Collection-sized JSON cap (4 MiB) for large playlist imports.
pub async fn capped_json_collection<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, String> {
    capped_json_with(resp, CAP_COLLECTION).await
}

/// Reads and parses a list-capped JSON response (2 MiB) from a media server.
pub async fn capped_json<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, String> {
    capped_json_with(resp, CAP_LIST).await
}

/// URL-safe random token (`n` chars from lowercase/digits/unpadded base64url).
pub fn random_token(n: usize) -> String {
    use base64::Engine;
    use rand::RngCore;
    let mut raw = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut raw);
    let s = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
    s.chars().take(n).collect()
}

/// Replaces any known secret strings inside an upstream error message with `<redacted>`.
pub fn redact(msg: impl Into<String>, secrets: &[&str]) -> String {
    let mut out = msg.into();
    for s in secrets {
        if !s.is_empty() {
            out = out.replace(s, "<redacted>");
        }
    }
    out
}

/// Validates a header/credential token (`1..=256` ASCII graphic bytes; blocks header injection and quotes).
pub fn valid_header_token<'a>(raw: &'a str, what: &str) -> Result<&'a str, SourceError> {
    let t = raw.trim();
    if t.is_empty() || t.len() > 256 || !t.bytes().all(|b| b.is_ascii_graphic() && b != b'"' && b != b'\\') {
        return Err(SourceError::bad_request(what));
    }
    Ok(t)
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::StatusCode;
    use std::net::Ipv6Addr;

    #[test]
    fn clean_server_url_blocks_remote_http_controls_and_at_userinfo() {
        assert!(clean_server_url("http://192.168.1.10:4533/", false).is_ok());
        assert!(clean_server_url("http://nas.local:8096", false).is_ok());
        assert!(clean_server_url("http://box.home.arpa:4533", false).is_ok());
        assert!(clean_server_url("http://music.other.arpa:4533", false).is_err());
        assert!(clean_server_url("http://music.example.com", false).is_err());
        assert!(
            clean_server_url("https://music.example.com:4533/rest", true).unwrap()
                == "https://music.example.com:4533"
        );
        assert!(clean_server_url("https://example.com/\r\nfoo", false).is_err());
        assert!(clean_server_url("https://@evil.com", false).is_err());
        assert!(clean_server_url("https://user:pw@evil.com", false).is_err());
        assert!(is_loopback_or_link_local("http://127.0.0.1:8080"));
        assert!(is_loopback_or_link_local("http://169.254.169.254"));
        assert!(is_loopback_or_link_local("https://[64:ff9b::127.0.0.1]:32400"));
        assert!(is_loopback_or_link_local("https://[2002:7f00:0001::1]:32400"));
        assert!(is_loopback_or_link_local("https://[fd00:ec2::254]:32400"));
        assert!(is_loopback_or_link_local("https://100.64.0.1:32400"));
        assert!(is_loopback_or_link_local("http://192.168.1.10:32400"));
    }

    #[test]
    fn http_only_for_local_addresses_and_https_everywhere() {
        for ok in [
            "http://localhost:4533",
            "http://127.0.0.1:4533/",
            "http://[::1]:8096",
            "http://192.168.1.25:32400",
            "http://10.0.0.5:8096",
            "http://172.16.4.2:4533",
            "http://100.64.1.2:4533",
            "http://nas:4533",
            "http://navidrome.local:4533/rest",
            "https://music.example.com/",
            "https://192-168-1-5.abc.plex.direct:32400",
        ] {
            assert!(clean_server_url(ok, true).is_ok(), "should accept {ok}");
        }

        assert_eq!(
            clean_server_url("http://navidrome.local:4533/rest/", true).unwrap(),
            "http://navidrome.local:4533"
        );

        for remote_http in [
            "http://music.example.com",
            "http://8.8.8.8:4533",
            "http://server.ts.net:8096",
            "http://[::]:4533",
            "http://0.0.0.0:4533",
        ] {
            let err = clean_server_url(remote_http, false).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST);
            assert!(
                err.message
                    .contains("plain http:// is only allowed for local addresses"),
                "expected plain local warning for {remote_http}, got: {}",
                err.message
            );
        }

        assert!(clean_server_url("http://user:pass@localhost:4533", false).is_err());
        assert!(clean_server_url("ftp://localhost:4533", false).is_err());
        let _v6: IpAddr = IpAddr::V6(Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 1));
        assert!(is_local_ip(_v6));
    }

    #[tokio::test]
    async fn gate_connector_rechecks_after_pending_connect_resumes_and_drops_conn() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use tower::{Layer, Service};

        struct PausedConn {
            dropped: Arc<AtomicBool>,
        }
        impl Drop for PausedConn {
            fn drop(&mut self) {
                self.dropped.store(true, Ordering::SeqCst);
            }
        }

        #[derive(Clone)]
        struct PausedConnector {
            calls: Arc<AtomicUsize>,
            entered: Arc<tokio::sync::Notify>,
            resume: Arc<tokio::sync::Notify>,
            dropped: Arc<AtomicBool>,
        }

        impl Service<()> for PausedConnector {
            type Response = PausedConn;
            type Error = Box<dyn std::error::Error + Send + Sync>;
            type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

            fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
                Poll::Ready(Ok(()))
            }

            fn call(&mut self, _req: ()) -> Self::Future {
                let calls = self.calls.clone();
                let entered = self.entered.clone();
                let resume = self.resume.clone();
                let dropped = self.dropped.clone();
                Box::pin(async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    entered.notify_one();
                    resume.notified().await;
                    Ok(PausedConn { dropped })
                })
            }
        }

        let allow = Arc::new(AtomicBool::new(true));
        let allow_c = allow.clone();
        let gate: NetworkGate = Arc::new(move || {
            if allow_c.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err("network changed while connecting".into())
            }
        });

        let calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());
        let dropped = Arc::new(AtomicBool::new(false));
        let mut svc = GateConnectorLayer::new(gate).layer(PausedConnector {
            calls: calls.clone(),
            entered: entered.clone(),
            resume: resume.clone(),
            dropped: dropped.clone(),
        });

        let fut = svc.call(());
        let handle = tokio::spawn(fut);
        entered.notified().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Simulate Android roaming after initial gate passed and while connect is still pending.
        allow.store(false, Ordering::SeqCst);
        resume.notify_one();

        let res = handle.await.unwrap();
        assert!(
            res.is_err(),
            "roam during connect must fail before handing out connection"
        );
        assert!(
            dropped.load(Ordering::SeqCst),
            "connection completed after roam must be dropped immediately without writing bytes"
        );
    }

    #[tokio::test]
    async fn reqwest_client_paused_connect_roam_sends_zero_request_bytes() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use tower::{Layer, Service};

        #[derive(Clone)]
        struct PauseLayer {
            entered: Arc<tokio::sync::Notify>,
            resume: Arc<tokio::sync::Notify>,
        }

        impl<S> Layer<S> for PauseLayer {
            type Service = PauseSvc<S>;
            fn layer(&self, inner: S) -> Self::Service {
                PauseSvc {
                    inner,
                    entered: self.entered.clone(),
                    resume: self.resume.clone(),
                }
            }
        }

        #[derive(Clone)]
        struct PauseSvc<S> {
            inner: S,
            entered: Arc<tokio::sync::Notify>,
            resume: Arc<tokio::sync::Notify>,
        }

        impl<S, Req> Service<Req> for PauseSvc<S>
        where
            S: Service<Req> + Clone + Send + 'static,
            S::Future: Send + 'static,
        {
            type Response = S::Response;
            type Error = S::Error;
            type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

            fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
                self.inner.poll_ready(cx)
            }

            fn call(&mut self, req: Req) -> Self::Future {
                let entered = self.entered.clone();
                let resume = self.resume.clone();
                let fut = self.inner.call(req);
                Box::pin(async move {
                    entered.notify_one();
                    resume.notified().await;
                    fut.await
                })
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let rx_bytes = Arc::new(AtomicUsize::new(0));
        let rx_c = rx_bytes.clone();
        let srv = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                loop {
                    if stream.readable().await.is_err() {
                        break;
                    }
                    match stream.try_read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            rx_c.fetch_add(n, Ordering::SeqCst);
                            let _ = stream
                                .write_all(
                                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                                )
                                .await;
                            break;
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                        Err(_) => break,
                    }
                }
            }
        });

        let allow = Arc::new(AtomicBool::new(true));
        let allow_c = allow.clone();
        let gate: NetworkGate = Arc::new(move || {
            if allow_c.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err("network changed while connecting".into())
            }
        });
        let entered = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());

        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .pool_max_idle_per_host(0)
            .connector_layer(PauseLayer {
                entered: entered.clone(),
                resume: resume.clone(),
            })
            .connector_layer(GateConnectorLayer::new(gate))
            .build()
            .unwrap();

        let req_handle = tokio::spawn(async move {
            client
                .post(format!("http://{addr}/Users/AuthenticateByName"))
                .header("Authorization", "Secret super-token")
                .body("{\"Username\":\"alice\",\"Pw\":\"secret-pw\"}")
                .send()
                .await
        });

        entered.notified().await;
        allow.store(false, Ordering::SeqCst);
        resume.notify_one();

        let resp = req_handle.await.unwrap();
        assert!(
            resp.is_err(),
            "roam during connect must abort reqwest before writing"
        );
        let _ = tokio::time::timeout(Duration::from_secs(2), srv).await;
        assert_eq!(
            rx_bytes.load(Ordering::SeqCst),
            0,
            "zero HTTP credential bytes may reach socket when roam happens mid-connect"
        );
    }
}
