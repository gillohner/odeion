//! Every connection this crate makes: speakers are met at addresses speakers have.
//!
//! What a device on the network says (its SSDP answer, its description, a Sonos topology) names
//! the addresses the node connects to next, so they are checked here:
//! - an address found on the network must be on it ([`found_at`]): private, shared or link-local, or
//!   in the subnet of one of the node's own interfaces; never this machine's loopback;
//! - a name leads only to such addresses, looked up for each connection;
//! - a redirect stays on the host that sent it;
//! - an answer is read up to [`ANSWER_MAX`] and for as long as the request may take.
//!
//! An address or a name the owner typed may lead anywhere, to loopback too (a renderer on the node's
//! own machine), except where cloud machines get their credentials from.

use crate::UpnpError;
use reqwest::blocking::{Client, RequestBuilder, Response};
use std::collections::BTreeSet;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use url::{Host, Url};

/// The most of one answer that is read. A description is some 10 KB, the topology of a large
/// Sonos home some 100 KB.
pub(crate) const ANSWER_MAX: usize = 1 << 20;

/// Where cloud machines ask for their metadata and credentials (AWS, Azure, Google, Oracle and
/// others at the first; containers on AWS, Scaleway, Tencent, Alibaba).
const METADATA_V4: [Ipv4Addr; 6] = [
    Ipv4Addr::new(169, 254, 169, 254),
    Ipv4Addr::new(169, 254, 170, 2),
    Ipv4Addr::new(169, 254, 170, 23),
    Ipv4Addr::new(169, 254, 42, 42),
    Ipv4Addr::new(169, 254, 0, 23),
    Ipv4Addr::new(100, 100, 100, 200),
];

/// The same over IPv6 (AWS and its containers, Google, Oracle, Scaleway, OpenStack).
const METADATA_V6: [Ipv6Addr; 6] = [
    Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254),
    Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x23),
    Ipv6Addr::new(0xfd20, 0x00ce, 0, 0, 0, 0, 0, 0x254),
    Ipv6Addr::new(0xfd00, 0x00c1, 0, 0, 0, 0, 0xa9fe, 0xa9fe),
    Ipv6Addr::new(0xfd00, 0x0042, 0, 0, 0, 0, 0, 0x42),
    Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0xa9fe, 0xa9fe),
];

/// Whether no speaker is ever at `ip`, whoever named it: not one device's address, or a cloud's
/// metadata service.
fn never(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0 || o[0] >= 224 || METADATA_V4.contains(&v4)
        }
        IpAddr::V6(v6) => v6.is_unspecified() || v6.is_multicast() || METADATA_V6.contains(&v6),
    }
}

/// Whether a speaker on this network can be at `ip`: a private, shared (CGNAT) or link-local
/// address (a network without DHCP), or one in the subnet of one of this machine's interfaces (a
/// LAN with public addresses). Never loopback.
fn speaker_at(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    if never(ip) || ip.is_loopback() {
        return false;
    }
    let local = match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private() || v4.is_link_local() || (o[0] == 100 && (o[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments()[0];
            (s & 0xfe00) == 0xfc00 || (s & 0xffc0) == 0xfe80
        }
    };
    local
        || if_addrs::get_if_addrs()
            .unwrap_or_default()
            .iter()
            .any(|i| in_subnet(&i.addr, ip))
}

/// Whether `ip` is in the subnet of interface address `own` (for IPv6 its /64, whatever length the
/// interface was given).
fn in_subnet(own: &if_addrs::IfAddr, ip: IpAddr) -> bool {
    if own.is_loopback() {
        return false;
    }
    match (own, ip) {
        (if_addrs::IfAddr::V4(own), IpAddr::V4(ip)) => {
            let mask = u32::from(own.netmask);
            mask.leading_ones() >= 8 && u32::from(own.ip) & mask == u32::from(ip) & mask
        }
        (if_addrs::IfAddr::V6(own), IpAddr::V6(ip)) => own.ip.segments()[..4] == ip.segments()[..4],
        _ => false,
    }
}

/// The address in `url`, when its host is one and not a name.
fn literal(url: &Url) -> Option<IpAddr> {
    match url.host()? {
        Host::Ipv4(ip) => Some(ip.into()),
        Host::Ipv6(ip) => Some(ip.into()),
        Host::Domain(_) => None,
    }
}

/// `url` when it is http(s) and has a host.
fn web(url: &str) -> Option<Url> {
    let url = Url::parse(url).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host().is_some()).then_some(url)
}

/// The names the owner typed that lead out of the home network or to this machine: they may, when
/// the owner gave them ([`typed`]).
static TYPED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

fn is_typed(name: &str) -> bool {
    TYPED.lock().unwrap_or_else(|e| e.into_inner()).contains(name)
}

/// Whether `location`, named by a device on the network, is a place to look for a speaker. (Where a
/// name leads is checked when it is looked up; one that may lead anywhere is only for the owner.)
pub(crate) fn found_at(location: &str) -> bool {
    web(location).is_some_and(|u| match u.host() {
        Some(Host::Domain(name)) => !is_typed(name),
        _ => literal(&u).is_some_and(speaker_at),
    })
}

/// Whether `location` is at the address `ip`.
pub(crate) fn is_at(location: &str, ip: IpAddr) -> bool {
    web(location)
        .and_then(|u| literal(&u))
        .is_some_and(|l| l.to_canonical() == ip.to_canonical())
}

/// Whether two URLs name the same host.
pub(crate) fn same_host(a: &str, b: &str) -> bool {
    matches!((web(a), web(b)), (Some(a), Some(b)) if a.host() == b.host())
}

/// `url`, which the description at `location` names, on the host that gave the description: a
/// speaker's services are its own, on whatever port. `None` when it is no http(s) address.
pub(crate) fn on_its_host(location: &Url, url: Url) -> Option<Url> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if url.host() == location.host() {
        return Some(url);
    }
    tracing::debug!(%location, named = %url, "a service named on another host is asked on the speaker's own");
    let mut own = url;
    own.set_host(location.host_str()).ok()?;
    Some(own)
}

/// The owner typed this description URL: a name in it may lead where no speaker is looked for
/// (`localhost`, this machine's own name, a host elsewhere), for as long as the node runs. So may
/// one that can't be looked up yet (a node that is up before its network).
pub(crate) fn typed(url: &str) {
    let url = web(url);
    let Some(Host::Domain(name)) = url.as_ref().and_then(Url::host) else {
        return;
    };
    if !lookup(name, 0).is_ok_and(|all| all.iter().all(|a| speaker_at(a.ip()))) {
        TYPED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(name.to_string());
    }
}

/// The addresses of `name`.
fn lookup(name: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    // (tests need names for this machine that are the same on every machine)
    #[cfg(test)]
    match name {
        "down.test" => return Err(std::io::ErrorKind::NotFound.into()),
        "lan.test" => return Ok(vec![([192, 168, 1, 20], port).into()]),
        n if n.ends_with(".test") => {
            return Ok(vec![([127, 0, 0, 3], port).into(), ([127, 0, 0, 1], port).into()])
        }
        _ => {}
    }
    Ok((name, port).to_socket_addrs()?.collect())
}

/// The addresses of `name` the node may connect to: a speaker's, or any for a name the owner typed.
fn allowed(name: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    let any = is_typed(name);
    let mut all = lookup(name, port)?;
    all.retain(|a| if any { !never(a.ip()) } else { speaker_at(a.ip()) });
    if all.is_empty() {
        return Err(std::io::Error::other(format!(
            "{name} leads to no address a speaker has"
        )));
    }
    Ok(all)
}

/// Where to connect for `host` (an address or a name) and `port`, by the same rules.
pub(crate) fn addresses(host: &str, port: u16) -> Result<Vec<SocketAddr>, UpnpError> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<IpAddr>() {
        Ok(ip) if never(ip) => Err(UpnpError::Other(format!(
            "{host} is not an address a speaker has"
        ))),
        Ok(ip) => Ok(vec![SocketAddr::new(ip, port)]),
        Err(_) => Ok(allowed(host, port)?),
    }
}

/// Names lead only where [`allowed`] says.
struct Speakers;

impl reqwest::dns::Resolve for Speakers {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let found = tokio::task::spawn_blocking(move || allowed(&host, 0)).await??;
            Ok(Box::new(found.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The client for speakers: the only one in this crate.
pub(crate) struct Http {
    client: Client,
    within: Duration,
}

impl Http {
    /// `within`: how long one request may take.
    pub(crate) fn new(within: Duration) -> Result<Self, UpnpError> {
        let client = Client::builder()
            .timeout(within)
            // (a proxy would look the name up itself)
            .no_proxy()
            .dns_resolver(Arc::new(Speakers))
            .redirect(reqwest::redirect::Policy::custom(|a| {
                let to = a.url();
                let same = a.previous().last().is_some_and(|from| from.host() == to.host());
                if !same || !matches!(to.scheme(), "http" | "https") {
                    a.error("a speaker's redirect to another host is not followed")
                } else if a.previous().len() > 5 {
                    a.error("too many redirects")
                } else {
                    a.follow()
                }
            }))
            .build()?;
        Ok(Self { client, within })
    }

    pub(crate) fn request(&self, method: reqwest::Method, url: &str) -> Result<RequestBuilder, UpnpError> {
        let ok = web(url).filter(|u| !literal(u).is_some_and(never));
        let url = ok.ok_or_else(|| UpnpError::Other(format!("{url} is not an address a speaker has")))?;
        Ok(self.client.request(method, url))
    }

    /// The text of what `url` answers, whatever its status.
    pub(crate) fn get(&self, url: &str) -> Result<(reqwest::StatusCode, String), UpnpError> {
        let resp = self.request(reqwest::Method::GET, url)?.send()?;
        Ok((resp.status(), self.text(resp)?))
    }

    /// An answer's text: given up when it is larger than [`ANSWER_MAX`], or still arriving when the
    /// request's time has passed again.
    pub(crate) fn text(&self, mut resp: Response) -> Result<String, UpnpError> {
        let since = Instant::now();
        let mut all = Vec::new();
        let mut part = [0u8; 8192];
        loop {
            let n = resp.read(&mut part)?;
            if n == 0 {
                return Ok(String::from_utf8_lossy(&all).into_owned());
            }
            all.extend_from_slice(&part[..n]);
            if all.len() > ANSWER_MAX {
                return Err(UpnpError::Other("the answer is too large for a speaker's".into()));
            }
            if since.elapsed() > self.within {
                return Err(UpnpError::Other("the answer took too long to arrive".into()));
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A fake device on `ip`: `answer` gets each request and the connection. Returns its address and
    /// how many requests came.
    pub(crate) fn device(
        ip: &str,
        answer: impl Fn(&str, &mut std::net::TcpStream) + Send + 'static,
    ) -> (SocketAddr, Arc<AtomicUsize>) {
        let listener = TcpListener::bind((ip, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let asked = Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                let mut buf = [0u8; 8192];
                let n = s.read(&mut buf).unwrap_or(0);
                count.fetch_add(1, Ordering::SeqCst);
                answer(&String::from_utf8_lossy(&buf[..n]), &mut s);
            }
        });
        (addr, asked)
    }

    /// Send `body` as a whole answer.
    pub(crate) fn whole(s: &mut std::net::TcpStream, status: &str, more: &str, body: &str) {
        let _ = write!(
            s,
            "HTTP/1.1 {status}\r\n{more}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn speakers_are_on_the_home_network() {
        for yes in [
            "192.168.1.20",
            "10.0.0.2",
            "172.20.1.1",
            "100.64.3.4",
            // No DHCP: every device picked its own
            "169.254.10.20",
            "169.254.169.7",
            "fd12:3456::7",
            "fe80::1",
            "::ffff:192.168.1.20",
        ] {
            assert!(speaker_at(ip(yes)), "{yes}");
        }
        for no in [
            "127.0.0.1",
            "127.0.1.1",
            "::1",
            "::ffff:127.0.0.1",
            "0.0.0.0",
            "::",
            "224.0.0.1",
            "255.255.255.255",
            "ff02::1",
            // Clouds' metadata and credentials
            "169.254.169.254",
            "169.254.170.2",
            "169.254.42.42",
            "::ffff:169.254.169.254",
            "100.100.100.200",
            "fd00:ec2::254",
            "fd20:ce::254",
            "fe80::a9fe:a9fe",
            // Carrying another address
            "64:ff9b::a9fe:a9fe",
            "2002:7f00:1::",
            "8.8.8.8",
        ] {
            assert!(!speaker_at(ip(no)), "{no}");
        }
    }

    #[test]
    fn a_public_address_is_a_speakers_only_in_the_nodes_own_subnet() {
        let v4 = |own: &str, mask: &str| {
            let netmask: std::net::Ipv4Addr = mask.parse().unwrap();
            if_addrs::IfAddr::V4(if_addrs::Ifv4Addr {
                ip: own.parse().unwrap(),
                netmask,
                prefixlen: u32::from(netmask).leading_ones() as u8,
                broadcast: None,
            })
        };
        let lan = v4("203.0.113.5", "255.255.255.0");
        assert!(in_subnet(&lan, ip("203.0.113.77")));
        assert!(!in_subnet(&lan, ip("203.0.114.77")));
        assert!(!in_subnet(&lan, ip("fd00::1")));
        assert!(!in_subnet(&v4("203.0.113.5", "0.0.0.0"), ip("8.8.8.8")));
        assert!(!in_subnet(&v4("127.0.0.1", "255.0.0.0"), ip("127.0.0.1")));
        let six = if_addrs::IfAddr::V6(if_addrs::Ifv6Addr {
            ip: "2001:db8:1:2::5".parse().unwrap(),
            netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff".parse().unwrap(),
            prefixlen: 128,
            broadcast: None,
        });
        assert!(in_subnet(&six, ip("2001:db8:1:2::9")));
        assert!(!in_subnet(&six, ip("2001:db8:1:3::9")));
    }

    #[test]
    fn locations_from_the_network() {
        assert!(found_at("http://192.168.1.20:1400/desc.xml"));
        assert!(found_at("http://speaker.lan/desc.xml"));
        for no in [
            "http://127.0.0.1:7788/",
            "http://[::1]/",
            "http://2130706433/",
            "http://169.254.169.254/latest/",
            "file:///etc/passwd",
            "ftp://192.168.1.20/",
            "nonsense",
        ] {
            assert!(!found_at(no), "{no}");
        }
        assert!(is_at("http://127.0.0.1:1/x", ip("127.0.0.1")));
        assert!(!is_at("http://127.0.0.2:1/x", ip("127.0.0.1")));
        assert!(!is_at("http://here.test/x", ip("127.0.0.1")));
    }

    #[test]
    fn redirects_stay_on_the_host() {
        let (other, asked) = device("127.0.0.2", |_, s| whole(s, "200 OK", "", "other"));
        let (own, _) = device("127.0.0.1", |_, s| whole(s, "200 OK", "", "own"));
        let (d, _) = device("127.0.0.1", move |req, s| {
            let to = match req.split(' ').nth(1) {
                Some("/away") => other,
                _ => own,
            };
            whole(s, "302 Found", &format!("Location: http://{to}/x\r\n"), "");
        });
        let http = Http::new(Duration::from_secs(5)).unwrap();
        assert!(http.get(&format!("http://{d}/away")).is_err());
        assert_eq!(asked.load(Ordering::SeqCst), 0, "the other host was never asked");
        assert_eq!(http.get(&format!("http://{d}/here")).unwrap().1, "own");
    }

    #[test]
    fn a_name_leads_only_to_a_speaker_unless_the_owner_typed_it() {
        let (d, asked) = device("127.0.0.1", |_, s| whole(s, "200 OK", "", "ok"));
        let named = format!("http://typed.test:{}/desc.xml", d.port());
        let http = Http::new(Duration::from_secs(5)).unwrap();
        assert!(http.get(&named).is_err());
        assert!(addresses("typed.test", d.port()).is_err());
        assert!(found_at(&named), "looked up when it is asked");
        assert_eq!(asked.load(Ordering::SeqCst), 0);
        typed(&named);
        // Each of its addresses is tried: the device is at the second
        assert_eq!(http.get(&named).unwrap().1, "ok");
        assert_eq!(addresses("typed.test", 1).unwrap().len(), 2);
        // A device on the network can't use it, nor another name for the same place
        assert!(!found_at(&named));
        assert!(http.get(&named.replace("typed", "other")).is_err());
        // One that can't be looked up yet is the owner's too; one on the home network needs nothing
        typed("http://down.test/desc.xml");
        typed("http://lan.test/desc.xml");
        assert!(is_typed("down.test") && !is_typed("lan.test"));
        // The metadata service is nobody's speaker
        let e = http.get("http://169.254.169.254/latest/").unwrap_err();
        assert!(e.to_string().contains("not an address a speaker has"), "{e}");
        assert!(addresses("169.254.169.254", 1255).is_err());
    }

    #[test]
    fn an_answer_is_given_up_when_too_large_or_too_slow() {
        let (d, _) = device("127.0.0.1", |req, s| match req.split(' ').nth(1) {
            Some("/large") => whole(s, "200 OK", "", &"x".repeat(ANSWER_MAX + 1)),
            Some("/fits") => whole(s, "200 OK", "", &"x".repeat(ANSWER_MAX)),
            // A byte at a time, always within the wait for the next
            _ => {
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
                for _ in 0..200 {
                    if s.write_all(b"x").is_err() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        });
        let http = Http::new(Duration::from_secs(20)).unwrap();
        assert!(http.get(&format!("http://{d}/large")).is_err());
        assert_eq!(http.get(&format!("http://{d}/fits")).unwrap().1.len(), ANSWER_MAX);
        let quick = Http::new(Duration::from_millis(500)).unwrap();
        assert!(quick.get(&format!("http://{d}/slow")).is_err());
    }
}
