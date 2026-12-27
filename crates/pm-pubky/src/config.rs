use serde::{Deserialize, Serialize};

/// Which Pubky network the node talks to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Network {
    #[default]
    Mainnet,
    /// A local `pubky-testnet` on the default ports.
    Testnet,
}

/// Pubky Passport in production (tests and development use `https://passport.staging.pubky.app`).
pub const PASSPORT_BASE: &str = "https://passport.pubky.app";

/// Nexus in staging (the default `nexus_base` for Odeion).
pub const DEFAULT_NEXUS_BASE: &str = "https://nexus.staging.pubky.app";

/// Pinakes in staging, for the node and the app without a node alike: the only place that names the
/// default. Production replaces it later: change this line then, and add the staging address to
/// `FORMER_PINAKES_BASES`.
pub const DEFAULT_PINAKES_BASE: &str = "https://pinakes.staging.pubky.app";

/// Defaults of earlier versions (the node's, the phone's). A setting kept from then means "the
/// default", so it moves on with it: see [`current_pinakes_base`].
const FORMER_PINAKES_BASES: [&str; 2] = [
    "https://8092--main--pinakes--gil.coder.riginode.xyz",
    "https://pinakes.pubky.org",
];

/// The Pinakes address to use for a saved one: a former default is [`DEFAULT_PINAKES_BASE`] now, any
/// other address is kept (without its last `/`).
pub fn current_pinakes_base(saved: &str) -> &str {
    let base = saved.trim().trim_end_matches('/');
    if FORMER_PINAKES_BASES.iter().any(|f| f.eq_ignore_ascii_case(base)) {
        DEFAULT_PINAKES_BASE
    } else {
        base
    }
}

/// Configuration for every upstream this crate talks to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PmPubkyConfig {
    /// Pinakes API base, without `/v1`.
    pub pinakes_base: String,
    /// Nexus API base, without `/v0`.
    pub nexus_base: String,
    /// Pubky Passport's origin: the Log in screen's "Log in with Pubky Passport" opens the node's
    /// sign-in request at `<origin>/authorize` there. Passport posts its approval to the relay the
    /// node already waits on, as Pubky Ring does.
    pub passport_base: String,
    /// Contact put in the `User-Agent` of every request, as upstreams ask.
    pub user_agent_contact: String,
    pub network: Network,
    /// File holding an exported Pubky session secret (grant or cookie). When
    /// set, the node restores the session at start and syncs its private
    /// posts folder. Keep the file mode 0600; it is a bearer credential.
    pub session_secret_file: Option<std::path::PathBuf>,
}

impl Default for PmPubkyConfig {
    fn default() -> Self {
        Self {
            pinakes_base: DEFAULT_PINAKES_BASE.into(),
            nexus_base: DEFAULT_NEXUS_BASE.into(),
            passport_base: PASSPORT_BASE.into(),
            user_agent_contact: "unknown".into(),
            network: Network::Mainnet,
            session_secret_file: None,
        }
    }
}

impl PmPubkyConfig {
    /// Upstreams require a real contact in the User-Agent and some block
    /// agents that name a code host (answers §7). Call before any network use.
    pub fn validate_contact(&self) -> Result<(), String> {
        validate_contact(&self.user_agent_contact)
    }

    /// The origin of [`Self::passport_base`] (`https://host[:port]`, nothing after it), or `None`
    /// when it is not an https address: then the Log in screen offers no Passport. A testnet
    /// node gets none unless `passport_base` is set for it: Passport's identities are on the
    /// public network, and a local relay is out of its reach.
    pub fn passport_origin(&self) -> Option<String> {
        if self.network == Network::Testnet && self.passport_base.trim() == PASSPORT_BASE {
            return None;
        }
        let u = url::Url::parse(self.passport_base.trim()).ok()?;
        (u.scheme() == "https" && u.host_str().is_some()).then(|| u.origin().ascii_serialization())
    }

    pub fn user_agent(&self) -> String {
        format!(
            "pubky-music-node/{} ({})",
            env!("CARGO_PKG_VERSION"),
            self.user_agent_contact
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_toml() {
        let c = PmPubkyConfig::default();
        assert_eq!(c.pinakes_base, DEFAULT_PINAKES_BASE);
        assert!(c.user_agent().starts_with("pubky-music-node/"));
        let partial: PmPubkyConfig = serde_json::from_str(r#"{"network":"testnet"}"#).unwrap();
        assert_eq!(partial.network, Network::Testnet);
        assert_eq!(partial.nexus_base, c.nexus_base);
        assert_eq!(partial.passport_base, "https://passport.pubky.app");
    }

    #[test]
    fn a_former_default_pinakes_moves_and_any_other_address_stays() {
        for old in [
            "https://8092--main--pinakes--gil.coder.riginode.xyz",
            " https://pinakes.pubky.org/ ",
            DEFAULT_PINAKES_BASE,
        ] {
            assert_eq!(current_pinakes_base(old), DEFAULT_PINAKES_BASE, "{old}");
        }
        for own in ["https://pinakes.example.org", "http://192.168.1.5:8092"] {
            assert_eq!(current_pinakes_base(&format!("{own}/")), own);
        }
    }

    #[test]
    fn passport_origin_is_https_and_only_the_origin() {
        let at = |b: &str| {
            PmPubkyConfig {
                passport_base: b.into(),
                ..Default::default()
            }
            .passport_origin()
        };
        assert_eq!(
            PmPubkyConfig::default().passport_origin().as_deref(),
            Some("https://passport.pubky.app")
        );
        assert_eq!(
            at("https://passport.staging.pubky.app/").as_deref(),
            Some("https://passport.staging.pubky.app")
        );
        assert_eq!(
            at(" https://p.example:8443/authorize?x#y ").as_deref(),
            Some("https://p.example:8443")
        );
        // Passport refuses plain http; anything else is no Passport at all
        assert_eq!(at("http://passport.pubky.app"), None);
        assert_eq!(at("javascript:alert(1)"), None);
        assert_eq!(at(""), None);
        assert_eq!(at("passport.pubky.app"), None);
        // A testnet node: none by default, the one set for it otherwise
        let testnet = |b: &str| {
            PmPubkyConfig {
                network: Network::Testnet,
                passport_base: b.into(),
                ..Default::default()
            }
            .passport_origin()
        };
        assert_eq!(testnet(PASSPORT_BASE), None);
        assert_eq!(
            testnet("https://passport.staging.pubky.app").as_deref(),
            Some("https://passport.staging.pubky.app")
        );
    }
}

/// A contact is an email address or a URL, not empty, not a placeholder and
/// not a code-host link.
pub fn validate_contact(contact: &str) -> Result<(), String> {
    let c = contact.trim();
    if c.is_empty() || c.eq_ignore_ascii_case("unknown") {
        return Err("set a contact (email or URL) for outbound User-Agent strings".into());
    }
    if c.to_ascii_lowercase().contains("github") {
        return Err("the contact must not reference github; use an email or your own site".into());
    }
    if !(c.contains('@') || c.starts_with("http://") || c.starts_with("https://")) {
        return Err("the contact must be an email address or an http(s) URL".into());
    }
    Ok(())
}

#[cfg(test)]
mod contact_tests {
    use super::validate_contact;

    #[test]
    fn contact_rules() {
        assert!(validate_contact("ops@example.org").is_ok());
        assert!(validate_contact("https://example.org/contact").is_ok());
        assert!(validate_contact("").is_err());
        assert!(validate_contact("unknown").is_err());
        assert!(validate_contact("https://github.com/x/y").is_err());
        assert!(validate_contact("just-a-name").is_err());
    }
}
