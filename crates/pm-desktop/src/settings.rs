//! The node this app talks to, remembered between starts.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// A local port and whose pages were shown there. What a page keeps in the webview belongs to its
/// address, so a port is never used for another node or another person on the same node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TunnelAt {
    pub port: u16,
    /// The node's iroh key.
    pub node: String,
    /// Who signed in there (z32).
    pub account: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Settings {
    pub node_url: String,
    pub token: String,
    /// The `host:port` this machine's player was last registered under.
    #[serde(default)]
    pub player_address: String,
    /// The node's stable id (`/v1/info`), to find it again on the LAN when its address changes.
    #[serde(default)]
    pub node_id: String,
    /// The node's iroh key (from its record, ADR 0013): reach it from anywhere.
    #[serde(default)]
    pub iroh: String,
    /// Whose node it is (z32), as the node said when the person agreed to sign in there. Empty for
    /// a node connected with a token typed by hand, and until the node has said it.
    #[serde(default)]
    pub owner: String,
    /// The person this device signs in as (z32): the owner, or someone with music access on their
    /// node. Only they approve its next sign-in. Empty for a node connected with a token.
    #[serde(default)]
    pub account: String,
    /// The account verified by this device itself (Step 1 Pubky Ring or a kept phone session),
    /// never from a node's `/v1/auth/pubky/poll` `user` claim.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub verified_account: String,
    /// The node's display name from `/v1/info` or its homeserver record.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub node_name: String,
    /// The local port this connection's pages were last shown at through the tunnel, asked for again
    /// at the next start ([`Settings::tunnel_port`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel_at: Option<TunnelAt>,
    /// This run only: the local end of the iroh tunnel (`http://127.0.0.1:<port>`) when the node is
    /// reached through it; empty when `node_url` answers directly.
    #[serde(skip)]
    pub via: String,
}

impl Settings {
    pub fn new(node_url: &str, token: &str) -> Self {
        Settings {
            node_url: normalize_url(node_url),
            token: token.trim().to_string(),
            player_address: String::new(),
            node_id: String::new(),
            iroh: String::new(),
            owner: String::new(),
            account: String::new(),
            verified_account: String::new(),
            node_name: String::new(),
            tunnel_at: None,
            via: String::new(),
        }
    }

    /// The device-verified account, only when it still matches `self.account`.
    pub fn verified(&self) -> Option<&str> {
        (!self.verified_account.is_empty() && self.verified_account == self.account)
            .then_some(self.verified_account.as_str())
    }

    /// The port to ask for again: only the one where this node was shown to this person.
    pub fn tunnel_port(&self) -> Option<u16> {
        self.tunnel_at
            .as_ref()
            .filter(|t| t.node == self.iroh && t.account == self.account)
            .map(|t| t.port)
    }

    /// `port` is where this node is shown to this person through the tunnel.
    pub fn keep_tunnel_port(&mut self, port: u16) {
        self.tunnel_at = Some(TunnelAt {
            port,
            node: self.iroh.clone(),
            account: self.account.clone(),
        });
    }

    /// Where the node is reached right now: the tunnel's local end, or `node_url`.
    pub fn base(&self) -> &str {
        if self.via.is_empty() {
            &self.node_url
        } else {
            &self.via
        }
    }

    /// Whether this device signs in as someone with music access on another person's node, not as
    /// its owner: the owner's routes are not for it.
    pub fn listener(&self) -> bool {
        !self.owner.is_empty() && !self.account.is_empty() && self.owner != self.account
    }

    /// Which of this device's download folders is this connection's: the node's, and on someone
    /// else's node one per person. What is kept there and waits to be sent (bookmarks, plays) is
    /// that person's alone, and the node knows a device as one person's.
    pub fn downloads_id(&self) -> String {
        if self.node_id.is_empty() || !self.listener() {
            return self.node_id.clone();
        }
        // (the person first: a folder's name is cut at 64 characters, `pm_offline::node_dir`)
        let person: String = self.account.chars().take(26).collect();
        format!("{person}-{}", self.node_id)
    }

    /// `scheme://host:port` of the node, as the web UI's page origin.
    pub fn origin(&self) -> Option<String> {
        let u = url::Url::parse(self.base()).ok()?;
        Some(u.origin().ascii_serialization())
    }
}

/// A typed address becomes a URL: `192.168.1.10:7788` → `http://192.168.1.10:7788`,
/// trailing slashes dropped.
pub fn normalize_url(input: &str) -> String {
    let s = input.trim().trim_end_matches('/');
    if s.contains("://") {
        s.to_string()
    } else {
        format!("http://{s}")
    }
}

pub fn load(path: &Path) -> Option<Settings> {
    let mut s: Settings = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    // Saved when only a node's owner could sign in: the owner is the person
    if s.account.is_empty() {
        s.account = s.owner.clone();
    }
    (!s.node_url.trim().is_empty()).then_some(s)
}

/// Where the wry shell kept its settings, so an upgrade keeps the connection.
pub fn legacy_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("APPDATA").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    Some(base.join("pubky-music").join("desktop.json"))
}

pub fn save(path: &Path, s: Option<&Settings>) -> anyhow::Result<()> {
    let Some(s) = s else {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => return Ok(()),
        }
    };
    write_atomic_0600(path, &serde_json::to_vec_pretty(s)?)?;
    Ok(())
}

/// Write `bytes` atomically with `0o600` permissions via a unique sibling temp file and rename.
pub(crate) fn write_atomic_0600(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_0600_via(path, path.parent().unwrap_or_else(|| Path::new(".")), bytes)
}

#[cfg(test)]
static FAIL_WRITE_DIRS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
    std::sync::LazyLock::new(Default::default);

#[cfg(test)]
pub(crate) fn set_fail_writes_in(dir: &Path, fail: bool) {
    let mut g = FAIL_WRITE_DIRS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if fail {
        g.insert(dir.to_path_buf());
    } else {
        g.remove(dir);
    }
}

/// Write `bytes` atomically with `0o600` permissions via a unique temp file in `temp_dir` and rename.
pub(crate) fn write_atomic_0600_via(path: &Path, temp_dir: &Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(test)]
    if FAIL_WRITE_DIRS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .contains(temp_dir)
    {
        return Err(std::io::Error::other("simulated disk full"));
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::create_dir_all(temp_dir)?;
    static WRITES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("settings");
    let side = temp_dir.join(format!(".{name}.{}-{n}.tmp", std::process::id()));
    let _ = std::fs::remove_file(&side);
    let written = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut open = std::fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.mode(0o600);
        }
        let mut f = open.open(&side)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&side, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&side);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_become_urls() {
        assert_eq!(normalize_url(" 192.168.1.10:7788/ "), "http://192.168.1.10:7788");
        assert_eq!(
            normalize_url("https://music.example.org/"),
            "https://music.example.org"
        );
    }

    #[test]
    fn origin_has_the_port() {
        let s = Settings::new("http://nas.local:7788/", "t");
        assert_eq!(s.origin().as_deref(), Some("http://nas.local:7788"));
        let s = Settings::new("https://music.example.org", "t");
        assert_eq!(s.origin().as_deref(), Some("https://music.example.org"));
    }

    #[test]
    fn round_trip_and_forget() {
        let dir = std::env::temp_dir().join(format!("pm-desktop-test-{}", std::process::id()));
        let path = dir.join("desktop.json");
        let s = Settings::new("http://a:1", "tok");
        save(&path, Some(&s)).unwrap();
        assert_eq!(load(&path), Some(s));
        // The wry shell's file had no player_address; it still loads.
        std::fs::write(&path, br#"{"node_url":"http://b:2","token":"x"}"#).unwrap();
        assert_eq!(load(&path).unwrap().node_url, "http://b:2");
        save(&path, None).unwrap();
        assert_eq!(load(&path), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A file from before the app told the person and the node's owner apart: the owner it names
    /// is who signed in, so they still are the ones to approve. Someone else on that node is kept
    /// apart from its owner.
    #[test]
    fn the_person_and_the_nodes_owner_are_kept_apart() {
        let dir = std::env::temp_dir().join(format!("pm-desktop-person-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("node.json");
        std::fs::write(&path, br#"{"node_url":"http://b:2","token":"x","owner":"olga"}"#).unwrap();
        let old = load(&path).unwrap();
        assert_eq!((old.account.as_str(), old.owner.as_str()), ("olga", "olga"));
        assert!(!old.listener(), "the owner");
        let mut s = old.clone();
        s.account = "anna".into();
        save(&path, Some(&s)).unwrap();
        let again = load(&path).unwrap();
        assert_eq!((again.account.as_str(), again.owner.as_str()), ("anna", "olga"));
        assert!(again.listener());
        assert!(
            !Settings::new("http://b:2", "tok").listener(),
            "a token typed by hand"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Two people on one node and one device: the owner keeps the folder from before, the other one
    /// gets their own, on disk too.
    #[test]
    fn downloads_are_kept_apart_per_person() {
        const OLGA: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        const ANNA: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const OTTO: &str = "8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty";
        let node = "7f1c3a52-93f0-4d0e-8a5e-0c9a4be1d001";
        let s = |account: &str, node: &str| Settings {
            node_id: node.into(),
            owner: OLGA.into(),
            account: account.into(),
            ..Settings::new("http://a:1", "t")
        };
        let dir = |s: &Settings| pm_offline::node_dir(Path::new("/d"), &s.downloads_id());
        assert_eq!(s(OLGA, node).downloads_id(), node);
        assert_eq!(s("", node).downloads_id(), node, "a token typed by hand");
        assert_eq!(s(ANNA, "").downloads_id(), "", "no node, no folder");
        let other = "7f1c3a52-93f0-4d0e-8a5e-0c9a4be1d002";
        let all = [
            dir(&s(OLGA, node)),
            dir(&s(ANNA, node)),
            dir(&s(OTTO, node)),
            dir(&s(ANNA, other)),
        ];
        let apart: std::collections::HashSet<_> = all.iter().collect();
        assert_eq!(apart.len(), all.len(), "{all:?}");
    }

    /// The local port a node was shown at through the tunnel is kept with the connection, and is
    /// used again only for the same node and the same person: what a page keeps in the webview
    /// belongs to its address, and must not show to anyone else.
    #[test]
    fn the_tunnels_port_is_one_nodes_and_one_persons() {
        let dir = std::env::temp_dir().join(format!("pm-desktop-port-{}", std::process::id()));
        let path = dir.join("node.json");
        let mut s = Settings {
            iroh: "node-a".into(),
            account: "anna".into(),
            ..Settings::new("http://a:1", "t")
        };
        assert_eq!(s.tunnel_port(), None);
        s.keep_tunnel_port(40123);
        s.via = "http://127.0.0.1:40123".into();
        save(&path, Some(&s)).unwrap();
        let again = load(&path).unwrap();
        assert_eq!(again.tunnel_port(), Some(40123));
        assert_eq!(again.via, "", "a start begins without a tunnel");
        for (node, account) in [
            ("node-b", "anna"),
            ("node-a", "otto"),
            ("node-a", ""),
            ("", "anna"),
        ] {
            let other = Settings {
                iroh: node.into(),
                account: account.into(),
                ..again.clone()
            };
            assert_eq!(other.tunnel_port(), None, "{node} {account}");
        }
        // A file from before
        std::fs::write(&path, br#"{"node_url":"http://b:2","token":"x","iroh":"node-a"}"#).unwrap();
        assert_eq!(load(&path).unwrap().tunnel_port(), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The file holds the node's token. Written in place and then chmod'ed, it was readable by
    /// anyone for a moment, and whoever had it open then reads the token through that handle for
    /// good (security review 2026-10-27, low). It is created 0600 under a side name and renamed
    /// into place: an old handle still sees the old file, and the new one never was wider.
    #[cfg(unix)]
    #[test]
    fn the_token_is_never_in_a_file_others_can_read() {
        use std::io::Read;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("pm-desktop-perm-{}", std::process::id()));
        let path = dir.join("node.json");
        std::fs::create_dir_all(&dir).unwrap();
        // A settings file from before, readable by others, held open by someone
        std::fs::write(&path, b"{}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let mut theirs = std::fs::File::open(&path).unwrap();
        let token = ["fresh", "token"].join("-"); // built at run time
        save(&path, Some(&Settings::new("http://a:1", &token))).unwrap();
        let mut seen = String::new();
        theirs.read_to_string(&mut seen).unwrap();
        assert!(!seen.contains(&token), "an old handle read the new token: {seen}");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "{mode:o}");
        assert_eq!(load(&path).unwrap().token, token);
        // Nothing is left beside it
        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, ["node.json"]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
