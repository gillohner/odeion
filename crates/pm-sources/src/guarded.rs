//! Public-address HTTP fetch guards (SSRF, redirect, DNS, and audio MIME verification) for
//! untrusted / user-supplied / third-party directory URLs (radio streams, RSS feeds, enclosures).

use crate::SourceError;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use url::{Host, Url};

#[derive(Clone, Default)]
pub struct TestAllow {
    #[cfg(any(test, feature = "test-hooks"))]
    origins: Arc<std::sync::RwLock<Vec<(String, u16)>>>,
}

impl TestAllow {
    pub fn allow_origin(&self, raw: &str) {
        #[cfg(any(test, feature = "test-hooks"))]
        if let Ok(u) = Url::parse(raw.trim()) {
            if let Some(host) = u.host_str() {
                let port = u.port_or_known_default().unwrap_or(80);
                let mut g = self.origins.write().unwrap_or_else(|e| e.into_inner());
                let key = (host.to_ascii_lowercase(), port);
                if !g.contains(&key) {
                    g.push(key);
                }
            }
        }
        #[cfg(not(any(test, feature = "test-hooks")))]
        let _ = raw;
    }

    fn allows_ip(&self, host: Option<&str>, ip: IpAddr, port: Option<u16>) -> bool {
        if pm_model::net::is_public_ip(ip) {
            return true;
        }
        #[cfg(any(test, feature = "test-hooks"))]
        {
            let g = self.origins.read().unwrap_or_else(|e| e.into_inner());
            let h_lower = host.map(|h| h.trim_matches(['[', ']']).to_ascii_lowercase());
            let ip_s = ip.to_string();
            g.iter().any(|(ah, ap)| {
                let ah_norm = ah.trim_matches(['[', ']']);
                let port_ok = port.is_none_or(|p| p == *ap);
                let host_ok = h_lower.as_deref() == Some(ah_norm) || ip_s == ah_norm;
                port_ok && host_ok
            })
        }
        #[cfg(not(any(test, feature = "test-hooks")))]
        {
            let _ = (host, port);
            false
        }
    }

    pub fn has_origin(&self, u: &Url) -> bool {
        #[cfg(any(test, feature = "test-hooks"))]
        {
            let g = self.origins.read().unwrap_or_else(|e| e.into_inner());
            let bare = u
                .host_str()
                .map(|h| h.trim_matches(['[', ']']).to_ascii_lowercase());
            let port = u.port_or_known_default().unwrap_or(80);
            g.iter()
                .any(|(ah, ap)| bare.as_deref() == Some(ah.trim_matches(['[', ']'])) && *ap == port)
        }
        #[cfg(not(any(test, feature = "test-hooks")))]
        {
            let _ = u;
            false
        }
    }
}

/// Whether `u` resolves syntactically to a globally public address (`pm_model::net::is_public_ip`).
pub fn is_public_url(u: &Url) -> bool {
    literal_allowed(u, &TestAllow::default())
}

fn literal_allowed(u: &Url, allow: &TestAllow) -> bool {
    let port = u.port_or_known_default().unwrap_or(80);
    match u.host() {
        Some(Host::Ipv4(v4)) => allow.allows_ip(None, IpAddr::V4(v4), Some(port)),
        Some(Host::Ipv6(v6)) => allow.allows_ip(None, IpAddr::V6(v6), Some(port)),
        Some(Host::Domain(d)) => {
            if d.trim_end_matches('.').is_empty() {
                return false;
            }
            let low = d.trim_end_matches('.').to_ascii_lowercase();
            if pm_model::net::is_localhost_domain(&low) {
                return allow.allows_ip(Some(&low), IpAddr::from([127, 0, 0, 1]), Some(port));
            }
            true
        }
        None => false,
    }
}

/// Validates a third-party shared URL: must be `https://` on a public address (non-loopback,
/// non-private, non-metadata), unless explicitly allowlisted as a test origin.
pub fn parse_shared_https_url(raw: &str, allow: &TestAllow) -> Result<Url, SourceError> {
    let u = parse_public_http_url(raw, allow)?;
    if u.scheme() != "https" {
        #[cfg(any(test, feature = "test-hooks"))]
        let is_test = u.host_str().is_some_and(|host| {
            let bare = host.trim_matches(['[', ']']).to_ascii_lowercase();
            let port = u.port_or_known_default().unwrap_or(80);
            allow
                .origins
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .any(|(ah, ap)| ah.trim_matches(['[', ']']) == bare && *ap == port)
        });
        #[cfg(not(any(test, feature = "test-hooks")))]
        let is_test = false;
        if !is_test {
            return Err(SourceError::bad_request("shared servers must use https://"));
        }
    }
    Ok(u)
}

/// Validate a stream or feed URL as HTTP(S) on a public (non-loopback, non-private, non-metadata) address.
pub fn parse_public_http_url(raw: &str, allow: &TestAllow) -> Result<Url, SourceError> {
    let trimmed = raw.trim();
    if trimmed.len() > 2048 {
        return Err(SourceError::bad_request("URL is too long"));
    }
    let u = Url::parse(trimmed).map_err(|_| SourceError::bad_request("bad URL"))?;
    if !matches!(u.scheme(), "http" | "https") || !literal_allowed(&u, allow) {
        return Err(SourceError::bad_request(
            "that address is not one this source may fetch from",
        ));
    }
    Ok(u)
}

fn filter_resolved_addrs(
    allow: &TestAllow,
    host: &str,
    found: impl IntoIterator<Item = SocketAddr>,
) -> std::io::Result<Vec<SocketAddr>> {
    let addrs: Vec<SocketAddr> = found
        .into_iter()
        .filter(|sa| allow.allows_ip(Some(host), sa.ip(), None))
        .collect();
    if addrs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "that address is not one this source may fetch from",
        ));
    }
    Ok(addrs)
}

struct GuardResolver(TestAllow);

impl reqwest::dns::Resolve for GuardResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let allow = self.0.clone();
        let host = name.as_str().to_string();
        Box::pin(async move {
            let found: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            let addrs = filter_resolved_addrs(&allow, &host, found)?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn redirect_policy(allow: TestAllow) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        let url = attempt.url().clone();
        if attempt.previous().len() >= 5 {
            attempt.error("too many redirects")
        } else if !matches!(url.scheme(), "http" | "https") || !literal_allowed(&url, &allow) {
            attempt.error("redirect target is not one this source may fetch from")
        } else {
            attempt.follow()
        }
    })
}

fn build_async_client(
    timeout: Option<Duration>,
    allow: TestAllow,
    redirect: reqwest::redirect::Policy,
) -> reqwest::Client {
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .no_proxy()
        .dns_resolver(Arc::new(GuardResolver(allow)))
        .redirect(redirect)
        .user_agent(concat!("odeion/", env!("CARGO_PKG_VERSION")));
    if let Some(t) = timeout {
        b = b.timeout(t);
    }
    b.build().expect("guarded async client")
}

pub fn async_client(timeout: Option<Duration>, allow: TestAllow) -> reqwest::Client {
    let redir = redirect_policy(allow.clone());
    build_async_client(timeout, allow, redir)
}

/// Async client for third-party shared URLs: public-only DNS, no proxy, and same-origin redirects.
pub fn same_origin_async_client(timeout: Option<Duration>, allow: TestAllow) -> reqwest::Client {
    build_async_client(timeout, allow, crate::media_server::same_origin_redirect_policy())
}

fn build_blocking_client(
    timeout: Duration,
    allow: TestAllow,
    redirect: reqwest::redirect::Policy,
) -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .no_proxy()
        .dns_resolver(Arc::new(GuardResolver(allow)))
        .redirect(redirect)
        .user_agent(concat!("odeion/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("guarded blocking client")
}

pub fn blocking_client(timeout: Duration, allow: TestAllow) -> reqwest::blocking::Client {
    let redir = redirect_policy(allow.clone());
    build_blocking_client(timeout, allow, redir)
}

/// Blocking client for third-party shared URLs: public-only DNS, no proxy, and same-origin redirects.
pub fn same_origin_blocking_client(timeout: Duration, allow: TestAllow) -> reqwest::blocking::Client {
    build_blocking_client(timeout, allow, crate::media_server::same_origin_redirect_policy())
}

/// Validate upstream `Content-Type` on audio proxy endpoints: never reflect active types such as
/// `text/html` or `image/svg+xml` verbatim; normalize onto a fixed safe audio MIME string.
pub fn safe_audio_mime(raw_ct: Option<&str>, fallback: &'static str) -> Result<&'static str, &'static str> {
    let ct = raw_ct
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !ct.is_empty()
        && !ct.starts_with("audio/")
        && ct != "application/ogg"
        && ct != "application/octet-stream"
        && ct != "video/mp4"
    {
        return Err("upstream answered non-audio content");
    }
    Ok(match ct.as_str() {
        "" | "application/octet-stream" => fallback,
        s if s.contains("flac") => "audio/flac",
        s if s.contains("opus") => "audio/opus",
        s if s.contains("ogg") || s.contains("vorbis") => "audio/ogg",
        s if s.contains("mp4") || s.contains("m4a") => "audio/mp4",
        s if s.contains("aacp") => "audio/aacp",
        s if s.contains("aac") => "audio/aac",
        s if s.contains("wav") => "audio/wav",
        s if s.contains("webm") => "audio/webm",
        s if s.contains("mpeg") || s.contains("mp3") => "audio/mpeg",
        _ => fallback,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_public_url_blocks_loopback_private_and_allows_explicit_test_origin() {
        let allow = TestAllow::default();
        assert!(parse_public_http_url("https://stream.example/radio.mp3", &allow).is_ok());
        assert!(parse_public_http_url("http://127.0.0.1:8080/a", &allow).is_err());
        assert!(parse_public_http_url("http://169.254.169.254/latest", &allow).is_err());
        assert!(parse_public_http_url("http://[::1]:8080/a", &allow).is_err());
        assert!(parse_public_http_url("http://localhost:8080/a", &allow).is_err());
        assert!(parse_public_http_url("http://localhost.:8080/a", &allow).is_err());
        assert!(parse_public_http_url("http://sub.localhost./a", &allow).is_err());
        assert!(parse_public_http_url("file:///etc/passwd", &allow).is_err());

        allow.allow_origin("http://127.0.0.1:12345");
        assert!(parse_public_http_url("http://127.0.0.1:12345/feed.xml", &allow).is_ok());
        assert!(parse_public_http_url("http://127.0.0.1:54321/evil", &allow).is_err());
    }

    #[tokio::test]
    async fn fec0_site_local_is_blocked_on_literal_redirect_and_dns() {
        let allow = TestAllow::default();
        // 1. Direct literal
        for url in ["http://[fec0::1]:8080/track", "http://[feff::ffff]/track"] {
            assert!(
                parse_public_http_url(url, &allow).is_err(),
                "literal must reject {url}"
            );
        }

        // 2. DNS resolution filtering
        let site_local: SocketAddr = "[fec0::1]:8080".parse().unwrap();
        let public: SocketAddr = "93.184.216.34:443".parse().unwrap();
        let err = filter_resolved_addrs(&allow, "cdn.example", [site_local]).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
        assert_eq!(
            filter_resolved_addrs(&allow, "cdn.example", [site_local, public]).unwrap(),
            vec![public]
        );

        // 3. HTTP redirect to fec0::/10 (both async and blocking clients)
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");
        let app = axum::Router::new().route(
            "/redir",
            axum::routing::get(|| async {
                (
                    axum::http::StatusCode::FOUND,
                    [(axum::http::header::LOCATION, "http://[fec0::1]:8080/track")],
                )
            }),
        );
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        let test_allow = TestAllow::default();
        test_allow.allow_origin(&base);
        let err = async_client(Some(Duration::from_secs(5)), test_allow.clone())
            .get(format!("{base}/redir"))
            .send()
            .await
            .unwrap_err();
        assert!(
            format!("{err:?}").contains("redirect target is not one this source may fetch from"),
            "async redirect to fec0::1 must be rejected by guard, got: {err:?}"
        );
        let url_blocking = format!("{base}/redir");
        let b_err = tokio::task::spawn_blocking(move || {
            blocking_client(Duration::from_secs(5), test_allow)
                .get(url_blocking)
                .send()
                .unwrap_err()
        })
        .await
        .unwrap();
        assert!(
            format!("{b_err:?}").contains("redirect target is not one this source may fetch from"),
            "blocking redirect to fec0::1 must be rejected by guard, got: {b_err:?}"
        );
    }

    #[test]
    fn safe_audio_mime_blocks_html_and_normalizes_audio() {
        assert!(safe_audio_mime(Some("text/html; charset=utf-8"), "audio/mpeg").is_err());
        assert!(safe_audio_mime(Some("image/svg+xml"), "audio/mpeg").is_err());
        assert_eq!(
            safe_audio_mime(Some("audio/flac; charset=binary"), "audio/mpeg"),
            Ok("audio/flac")
        );
        assert_eq!(
            safe_audio_mime(Some("application/ogg"), "audio/mpeg"),
            Ok("audio/ogg")
        );
        assert_eq!(safe_audio_mime(None, "audio/mpeg"), Ok("audio/mpeg"));
    }
}
