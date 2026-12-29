//! IP address allow-listing shared across the node, streaming sources, and phone mode.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Whether an outbound fetch for `peer` may connect to `ip`: never link-local (`169.254.0.0/16`
/// cloud metadata, `fe80::/10`), site-local (`fec0::/10`), IPv4-compatible/translated (`::/96`,
/// `::ffff:0:0:0/96`), Teredo (`2001::/32`), discard (`100::/64`), documentation, `192.0.0.0/24`,
/// unspecified, multicast, broadcast, `0/8`, `240/4`, or NAT64 local-use `64:ff9b:1::/48`;
/// loopback only when `peer` is loopback; private/CGNAT addresses only with `lan`.
pub fn ip_allowed(ip: IpAddr, peer: Option<IpAddr>, lan: bool) -> bool {
    if matches!(ip, IpAddr::V6(v6) if v6.segments()[..3] == [0x64, 0xff9b, 1]) {
        return false;
    }
    let ip = embedded_v4(ip);
    let link_local = match ip {
        IpAddr::V4(v4) => v4.is_link_local() || v4.is_broadcast(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    };
    let reserved = match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0 || o[0] >= 240 || v4.is_documentation() || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            // Deprecated IPv4-compatible ::/96 (excluding :: and ::1), SIIT ::ffff:0:0:0/96,
            // discard 100::/64, deprecated site-local fec0::/10, Teredo 2001::/32, doc 2001:db8::/32.
            (s[..6] == [0; 6] && !v6.is_loopback())
                || s[..6] == [0, 0, 0, 0, 0xffff, 0]
                || s[..4] == [0x100, 0, 0, 0]
                || (s[0] & 0xffc0) == 0xfec0
                || (s[0] == 0x2001 && s[1] == 0)
                || (s[0] == 0x2001 && s[1] == 0x0db8)
        }
    };
    if ip.is_unspecified() || ip.is_multicast() || link_local || reserved {
        return false;
    }
    let private = match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private() || (o[0] == 100 && (o[1] & 0xc0) == 64) || (o[0] == 198 && (o[1] & 0xfe) == 18)
        }
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    };
    if private && !lan {
        return false;
    }
    if ip.is_loopback() {
        return peer.is_some_and(|p| {
            match p {
                IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(p, IpAddr::V4),
                v4 => v4,
            }
            .is_loopback()
        });
    }
    true
}

/// Whether `ip` is a globally routable public address (no loopback, LAN, CGNAT, or link-local).
pub fn is_public_ip(ip: IpAddr) -> bool {
    ip_allowed(ip, None, false)
}

/// Whether `host` names `localhost` or a `.localhost` subdomain (ignoring trailing FQDN dots
/// and ASCII case).
pub fn is_localhost_domain(host: &str) -> bool {
    let low = host.trim_end_matches('.').to_ascii_lowercase();
    low == "localhost" || low.ends_with(".localhost")
}

fn embedded_v4(ip: IpAddr) -> IpAddr {
    let IpAddr::V6(v6) = ip else { return ip };
    if let Some(v4) = v6.to_ipv4_mapped() {
        return IpAddr::V4(v4);
    }
    let s = v6.segments();
    if s[0..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
        return IpAddr::V4(Ipv4Addr::new(
            (s[6] >> 8) as u8,
            s[6] as u8,
            (s[7] >> 8) as u8,
            s[7] as u8,
        ));
    }
    if s[0] == 0x2002 {
        return IpAddr::V4(Ipv4Addr::new(
            (s[1] >> 8) as u8,
            s[1] as u8,
            (s[2] >> 8) as u8,
            s[2] as u8,
        ));
    }
    let _ = Ipv6Addr::LOCALHOST;
    ip
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_ip_rejects_private_loopback_link_local_and_embedded() {
        assert!(is_public_ip("93.184.216.34".parse().unwrap()));
        assert!(is_public_ip(
            "2606:2800:220:1:248:1893:25c8:1946".parse().unwrap()
        ));
        for bad in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "192.0.0.170",
            "192.0.2.1",
            "198.18.0.1",
            "0.0.0.0",
            "240.0.0.1",
            "::1",
            "::127.0.0.1",
            "::ffff:0:a9fe:a9fe",
            "100::1",
            "2001::1",
            "2001:db8::1",
            "fe80::1",
            "fc00::1",
            "fec0::1",
            "feff::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::10.0.0.1",
            "64:ff9b:1::1",
            "2002:7f00:1::1",
        ] {
            assert!(!is_public_ip(bad.parse().unwrap()), "must reject {bad}");
        }
        let lo: IpAddr = "::1".parse().unwrap();
        assert!(ip_allowed(lo, Some(lo), false));
        assert!(!ip_allowed("::127.0.0.1".parse().unwrap(), Some(lo), false));
    }
}
