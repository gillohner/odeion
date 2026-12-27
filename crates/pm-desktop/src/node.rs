//! The few node calls the shell makes itself; everything else is the web UI.

use crate::settings::Settings;
use serde::Deserialize;
use std::time::Duration;

fn client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(8))
        .user_agent(concat!("pubky-music-desktop/", env!("CARGO_PKG_VERSION")))
        .build()
}

fn api(s: &Settings, path: &str) -> String {
    format!("{}/v1/{path}", s.base().trim_end_matches('/'))
}

/// What the node says about itself.
#[derive(Debug, Deserialize, Default)]
pub struct Info {
    #[serde(default)]
    pub name: String,
    /// Stable node id (nodes before LAN discovery have none).
    #[serde(default)]
    pub id: String,
}

/// Why a probe failed.
#[derive(Debug)]
pub enum ProbeError {
    /// Nothing answered at that address (maybe the node moved).
    Unreachable(String),
    /// The node answered and wants this device signed in first (no token yet).
    NeedsSignIn,
    /// The node answered and refused the device's sign-in: it ended there (Make a new token, the
    /// node signed in as someone else). The app signs in again.
    Refused,
    /// The node answered and said no, or something else went wrong.
    Other(String),
}

/// What [`ProbeError::Refused`] reads as; the connect page's reconnect doesn't wait on it.
pub const REFUSED: &str = "The node refused the token";
/// What [`ProbeError::NeedsSignIn`] reads as.
pub const NEEDS_SIGN_IN: &str = "Sign in to the node with Pubky Ring";

impl From<ProbeError> for String {
    fn from(e: ProbeError) -> String {
        match e {
            ProbeError::Unreachable(m) | ProbeError::Other(m) => m,
            ProbeError::NeedsSignIn => NEEDS_SIGN_IN.into(),
            ProbeError::Refused => REFUSED.into(),
        }
    }
}

/// Check the node answers and accepts the token; returns its name and id.
pub async fn probe(s: &Settings) -> Result<Info, ProbeError> {
    let resp = client()
        .map_err(|e| ProbeError::Other(e.to_string()))?
        .get(api(s, "info"))
        .bearer_auth(&s.token)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() || e.is_connect() {
                ProbeError::Unreachable(format!("Can't reach {}", s.node_url))
            } else {
                ProbeError::Unreachable(format!("Can't reach {}: {e}", s.node_url))
            }
        })?;
    let code = resp.status().as_u16();
    if (200..=299).contains(&code) {
        return Ok(resp.json::<Info>().await.unwrap_or_default());
    }
    let body = resp.text().await.unwrap_or_default();
    Err(refusal(code, s.token.is_empty(), &body))
}

/// Why the node didn't take this request: `code`, whether this device sent no token, and what
/// the node said. A node without a token answers only directly (401) and only at 127.0.0.1 or
/// localhost (403), and says so ("no API token"); without a token anything else refused asks for
/// a sign-in; a token it refuses is [`ProbeError::Refused`].
fn refusal(code: u16, no_token: bool, body: &str) -> ProbeError {
    match code {
        401 | 403 if no_token && body.contains("no API token") => {
            ProbeError::Other(body.chars().take(200).collect())
        }
        401 | 403 if no_token => ProbeError::NeedsSignIn,
        401 | 403 => ProbeError::Refused,
        code => ProbeError::Other(format!("The node answered {code}")),
    }
}

/// The node's own Pubky Ring sign-in, as the web page uses it (`/v1/auth/pubky/start`).
#[derive(Debug, Default, Deserialize)]
pub struct SignInStarted {
    pub id: String,
    /// `pubkyauth://…`, for Ring.
    pub url: String,
    /// Whose node it says it is (z32).
    #[serde(default)]
    pub owner: String,
    /// The owner's name, as the node knows it.
    #[serde(default)]
    owner_face: Option<Face>,
    #[serde(default)]
    pub node_name: String,
}

/// A person as the node names them.
#[derive(Debug, Default, Deserialize)]
struct Face {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
}

/// `/v1/auth/pubky/poll`'s answer.
#[derive(Debug, Default, Deserialize)]
struct SignInStatus {
    status: String,
    #[serde(default)]
    token: Option<String>,
    /// Who approved (z32).
    #[serde(default)]
    user: Option<String>,
    /// `owner` or `listener`.
    #[serde(default)]
    role: Option<String>,
    /// Who approved, when they were refused.
    #[serde(default)]
    approver: Option<Face>,
}

/// A z32 key without the `pubky` prefix some write it with (only a whole key's: a plain key may
/// itself start with those letters).
pub fn bare(key: &str) -> &str {
    let key = key.trim();
    key.strip_prefix("pubky").filter(|k| k.len() == 52).unwrap_or(key)
}

/// A key as people read it: its first and last letters.
pub fn short(key: &str) -> String {
    let letters: Vec<char> = bare(key).chars().collect();
    if letters.len() <= 10 {
        return letters.into_iter().collect();
    }
    let part = |c: &[char]| c.iter().collect::<String>();
    format!("{}…{}", part(&letters[..4]), part(&letters[letters.len() - 4..]))
}

/// A name someone else wrote, for one line of the page: no control characters or direction marks
/// (they could reorder the words around it), at most 60 letters.
pub fn one_line(name: &str) -> String {
    let marks = |c: char| matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let line: String = name
        .chars()
        .filter(|&c| !c.is_control() && !marks(c))
        .take(60)
        .collect();
    line.trim().to_string()
}

/// The name the node gives `key`, else the key's short form. A node can write anything there: only
/// the face of that very key counts.
fn name_of(face: Option<&Face>, key: &str) -> String {
    let name = face
        .filter(|f| bare(&f.id) == bare(key))
        .map(|f| one_line(&f.name))
        .unwrap_or_default();
    if name.is_empty() {
        short(key)
    } else {
        name
    }
}

/// A key as the app compares and keeps it (z32), if `text` is one.
fn key_of(text: &str) -> Option<String> {
    pm_pubky::homeserver::PublicKey::try_from(bare(text))
        .ok()
        .map(|k| k.z32())
}

impl SignInStarted {
    /// The owner's name, else the short form of their key.
    pub fn owner_name(&self) -> String {
        name_of(self.owner_face.as_ref(), &self.owner)
    }

    /// Whether the person knows whose node this is: the one they agreed to or signed in at before
    /// (`s.owner`), else, the first time, their own (`s.account`). Else they are asked first, before
    /// Pubky Ring is; also when someone else's node now calls itself theirs.
    pub fn expected(&self, s: &Settings) -> bool {
        let owner = bare(&self.owner);
        let known = if s.owner.is_empty() { &s.account } else { &s.owner };
        !owner.is_empty() && owner == bare(known)
    }
}

/// The sign-in's end: `Ok(Some((token, who approved)))` only for the node's owner (role `owner`, the
/// key the node named at the start) or for someone else with music access there (role `listener`),
/// and only for `account` when the app knows who signs in: a credential of someone else's would
/// show their library and keep their sign-ins.
fn accepted(
    st: &SignInStatus,
    started: &SignInStarted,
    account: &str,
) -> Result<Option<(String, String)>, String> {
    let (owner, account) = (bare(&started.owner), bare(account));
    let who = st.user.as_deref().and_then(key_of).unwrap_or_default();
    let who = who.as_str();
    let other_account = || {
        format!(
            "You approved as {}. Pick {} in Pubky Ring and try again",
            name_of(st.approver.as_ref(), who),
            if account == owner {
                started.owner_name()
            } else {
                short(account)
            }
        )
    };
    match st.status.as_str() {
        "ok" => {
            if who.is_empty() {
                return Err("The node didn't say who signed in; update the node".into());
            }
            if !account.is_empty() && who != account {
                return Err(other_account());
            }
            // What the node says must fit together: the owner is the key it named, a listener isn't
            let fits = match st.role.as_deref() {
                Some("owner") => who == owner,
                Some("listener") => who != owner,
                _ => false,
            };
            if !fits {
                return Err("The node's answer doesn't match whose node it is; try again".into());
            }
            st.token
                .clone()
                .filter(|t| !t.is_empty())
                .map(|t| Some((t, who.to_string())))
                .ok_or_else(|| "The node sent no sign-in".to_string())
        }
        "pending" => Ok(None),
        "denied" if !account.is_empty() && !who.is_empty() && who != account => Err(other_account()),
        "denied" => Err(format!(
            "{} has no music access on this node. {} can give it in Settings › This node",
            if who.is_empty() {
                "That account".to_string()
            } else {
                name_of(st.approver.as_ref(), who)
            },
            started.owner_name()
        )),
        "expired" => Err("The sign-in expired: try again".into()),
        other => Err(format!("The node answered {other}")),
    }
}

/// Starts a Pubky Ring sign-in at the node: this device gets a credential of its own from the
/// node (ADR 0008), never one stored on the homeserver. As a device's, it is kept apart from the
/// browser sessions of the page: the page's Log out and the browsers' cap leave it. Nothing goes to
/// Pubky Ring yet: the node only says whose it is ([`SignInStarted::expected`]).
pub async fn start_sign_in(s: &Settings) -> Result<SignInStarted, String> {
    let resp = client()
        .map_err(|e| e.to_string())?
        .post(api(s, "auth/pubky/start"))
        .json(&serde_json::json!({"device": true}))
        // The node looks the homeserver records up first (up to 9 s, `pm_pubky::records`)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Can't reach the node: {e}"))?;
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let body: serde_json::Value = resp.json().await.unwrap_or_default();
        return Err(body["error"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| format!("The node answered {code}")));
    }
    let mut started: SignInStarted = resp.json().await.map_err(|e| e.to_string())?;
    started.owner = key_of(&started.owner)
        .ok_or_else(|| "The node didn't say whose it is; update the node".to_string())?;
    ring_request_is_a_sign_in(&started.url)?;
    Ok(started)
}

/// The address the node was reached at isn't tied to its key, so the request it hands back is
/// checked before Ring shows it: a sign-in asks Ring for exactly
/// [`pm_pubky::homeserver::CONTROLLER_CAPABILITIES`] (read the public profile, nothing more).
pub fn ring_request_is_a_sign_in(url: &str) -> Result<(), String> {
    let refuse = || "The node asked Pubky Ring for more than a sign-in; nothing was sent to Ring".to_string();
    let parsed = url::Url::parse(url).map_err(|_| refuse())?;
    if parsed.scheme() != "pubkyauth" {
        return Err(refuse());
    }
    let caps: Vec<String> = parsed
        .query_pairs()
        .filter(|(k, _)| k == "caps")
        .map(|(_, v)| v.into_owned())
        .collect();
    if caps != [pm_pubky::homeserver::CONTROLLER_CAPABILITIES] {
        return Err(refuse());
    }
    Ok(())
}

/// One look at a sign-in started with [`start_sign_in`]: `Ok(Some((token, who approved)))` once
/// someone it is for approved, `Ok(None)` while it waits (or the node can't be reached for a
/// moment), `Err` when it ended or someone else approved ([`accepted`]).
pub async fn poll_sign_in(s: &Settings, started: &SignInStarted) -> Result<Option<(String, String)>, String> {
    let url = reqwest::Url::parse_with_params(&api(s, "auth/pubky/poll"), &[("id", &started.id)])
        .map_err(|e| e.to_string())?;
    let Ok(resp) = client().map_err(|e| e.to_string())?.get(url).send().await else {
        return Ok(None);
    };
    let Ok(st) = resp.json::<SignInStatus>().await else {
        return Ok(None);
    };
    accepted(&st, started, &s.account)
}

/// Register this machine's player with its key: one zone per DAC appears in the UI. Answers the
/// node's ids for the player's outputs (`net:<address>/<output>`).
#[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
pub async fn add_endpoint(s: &Settings, address: &str, key: &pm_stream::Key) -> Result<Vec<String>, String> {
    let resp = client()
        .map_err(|e| e.to_string())?
        .post(api(s, "outputs/endpoints"))
        .bearer_auth(&s.token)
        .json(&serde_json::json!({ "address": address, "key": key.expose() }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let resp = resp.error_for_status().map_err(|e| e.to_string())?;
    let outputs: Vec<serde_json::Value> = resp.json().await.unwrap_or_default();
    Ok(outputs
        .iter()
        .filter_map(|o| o.get("id").and_then(|v| v.as_str()).map(str::to_owned))
        .collect())
}

/// Forget an old player address, so the zone list does not fill with ghosts.
#[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
pub async fn remove_endpoint(s: &Settings, address: &str) -> Result<(), String> {
    let enc = address
        .replace('%', "%25")
        .replace('/', "%2F")
        .replace(':', "%3A");
    let resp = client()
        .map_err(|e| e.to_string())?
        .delete(api(s, &format!("outputs/endpoints/{enc}")))
        .bearer_auth(&s.token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    resp.error_for_status().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_gets_only_a_sign_in_request() {
        let caps = pm_pubky::homeserver::CONTROLLER_CAPABILITIES;
        let with = |c: &str| {
            let mut u = url::Url::parse("pubkyauth:///").unwrap();
            u.query_pairs_mut()
                .append_pair("relay", "https://httprelay.example/link")
                .append_pair("secret", "AAAA")
                .append_pair("caps", c);
            u.to_string()
        };
        assert!(ring_request_is_a_sign_in(&with(caps)).is_ok());
        for bad in [
            "/:rw",
            "/pub/pubky.app/:rw",
            "/pub/pubky.app/:r,/pub/odeion/:rw",
            "",
        ] {
            assert!(ring_request_is_a_sign_in(&with(bad)).is_err(), "{bad}");
        }
        let twice = format!("{}&caps=%2F%3Arw", with(caps));
        assert!(ring_request_is_a_sign_in(&twice).is_err(), "a second caps");
        let none = with(caps).replace("caps=", "c=");
        assert!(ring_request_is_a_sign_in(&none).is_err(), "no caps");
        let other = with(caps).replace("pubkyauth:", "https:");
        assert!(ring_request_is_a_sign_in(&other).is_err(), "not a Ring request");
    }

    /// The node's refusals as the app reads them: a tokenless node's own reason, a sign-in it
    /// asks for, a token it refuses, anything else as is.
    #[test]
    fn the_nodes_refusals_are_read_apart() {
        let tokenless = "this node has no API token, so it answers only at 127.0.0.1 or localhost";
        match refusal(403, true, tokenless) {
            ProbeError::Other(m) => assert!(m.contains("no API token"), "{m}"),
            e => panic!("{e:?}"),
        }
        let remote = "this node has no API token, so it answers only directly";
        match refusal(401, true, remote) {
            ProbeError::Other(m) => assert!(m.contains("only directly"), "over a proxy or iroh: {m}"),
            e => panic!("{e:?}"),
        }
        assert!(matches!(refusal(403, true, "forbidden"), ProbeError::NeedsSignIn));
        assert!(matches!(refusal(401, true, ""), ProbeError::NeedsSignIn));
        assert!(matches!(refusal(401, false, ""), ProbeError::Refused));
        assert!(
            matches!(refusal(403, false, tokenless), ProbeError::Refused),
            "with a token, a refusal"
        );
        match refusal(503, false, "") {
            ProbeError::Other(m) => assert_eq!(m, "The node answered 503"),
            e => panic!("{e:?}"),
        }
        let long = "no API token ".repeat(40);
        match refusal(403, true, &long) {
            ProbeError::Other(m) => assert_eq!(m.chars().count(), 200, "cut to 200"),
            e => panic!("{e:?}"),
        }
    }

    const OLGA: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
    const ANNA: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
    const OTTO: &str = "8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty";

    /// Olga's node, as it answers the start of a sign-in.
    fn olgas() -> SignInStarted {
        serde_json::from_value(serde_json::json!({
            "id": "s1", "url": "pubkyauth://signin", "owner": OLGA, "node_name": "Living room",
            "owner_face": {"id": OLGA, "name": "Olga"},
        }))
        .unwrap()
    }

    fn ok(user: &str, role: &str) -> SignInStatus {
        SignInStatus {
            status: "ok".into(),
            token: Some("pmo_t".into()),
            user: Some(user.into()),
            role: Some(role.into()),
            ..Default::default()
        }
    }

    fn token_for(who: &str) -> Result<Option<(String, String)>, String> {
        Ok(Some(("pmo_t".into(), who.into())))
    }

    /// The node's own owner signs in as before: their approval counts, nobody else's; the key may
    /// carry the `pubky` prefix.
    #[test]
    fn on_their_own_node_only_the_owners_approval_signs_the_app_in() {
        assert_eq!(accepted(&ok(OLGA, "owner"), &olgas(), OLGA), token_for(OLGA));
        assert_eq!(
            accepted(&ok(&format!("pubky{OLGA}"), "owner"), &olgas(), OLGA),
            token_for(OLGA)
        );
        for (st, why) in [
            (ok(ANNA, "listener"), "a listener's credential"),
            (ok(OLGA, "listener"), "the owner as a listener"),
            (ok(ANNA, "owner"), "another key as owner"),
            (ok("", "owner"), "no key"),
            (ok(OLGA, "app"), "another role"),
            (
                SignInStatus {
                    role: None,
                    ..ok(OLGA, "")
                },
                "an older node that names no role",
            ),
            (
                SignInStatus {
                    token: Some(String::new()),
                    ..ok(OLGA, "owner")
                },
                "no credential",
            ),
        ] {
            assert!(accepted(&st, &olgas(), OLGA).is_err(), "{why}");
        }
        let pending = SignInStatus {
            status: "pending".into(),
            ..Default::default()
        };
        assert_eq!(accepted(&pending, &olgas(), OLGA), Ok(None));
    }

    /// On someone else's node: the person with music access who began the sign-in, and nobody else,
    /// the node's owner included.
    #[test]
    fn someone_with_music_access_signs_the_app_in_as_themselves_only() {
        assert_eq!(accepted(&ok(ANNA, "listener"), &olgas(), ANNA), token_for(ANNA));
        for (st, why) in [
            (ok(OTTO, "listener"), "another listener"),
            (ok(OLGA, "owner"), "the owner"),
            (ok(ANNA, "owner"), "a listener called the owner"),
            (ok("", "listener"), "nobody"),
        ] {
            assert!(accepted(&st, &olgas(), ANNA).is_err(), "{why}");
        }
        let e = accepted(&ok(OTTO, "listener"), &olgas(), ANNA).unwrap_err();
        assert!(e.contains(&short(OTTO)) && e.contains(&short(ANNA)), "{e}");
    }

    /// By address nobody said who signs in: the owner, or someone with music access (the page has
    /// named the owner before). The node's words must still fit together.
    #[test]
    fn by_address_the_owner_or_someone_with_music_access_signs_in() {
        assert_eq!(accepted(&ok(OLGA, "owner"), &olgas(), ""), token_for(OLGA));
        assert_eq!(accepted(&ok(ANNA, "listener"), &olgas(), ""), token_for(ANNA));
        assert!(accepted(&ok(ANNA, "owner"), &olgas(), "").is_err());
        assert!(accepted(&ok(OLGA, "listener"), &olgas(), "").is_err());
    }

    /// Pubky Ring is asked at once only for a node the person knows whose it is: their own, or the
    /// one they agreed to. A node that changed its owner since is not that one.
    #[test]
    fn a_node_of_someone_unexpected_is_asked_about_first() {
        let s = |account: &str, owner: &str| Settings {
            account: account.into(),
            owner: owner.into(),
            ..Settings::new("http://a:1", "")
        };
        assert!(olgas().expected(&s(OLGA, "")), "their own");
        assert!(olgas().expected(&s(ANNA, OLGA)), "agreed to");
        assert!(olgas().expected(&s("", OLGA)), "agreed to, by address");
        assert!(!olgas().expected(&s(ANNA, "")), "someone else's");
        assert!(!olgas().expected(&s("", "")), "by address, not named yet");
        assert!(
            !olgas().expected(&s(ANNA, ANNA)),
            "was theirs, has another owner now"
        );
        assert!(!olgas().expected(&s(ANNA, OTTO)), "another owner than agreed to");
        assert!(
            !olgas().expected(&s(OLGA, OTTO)),
            "was someone else's, says it is theirs now"
        );
    }

    /// No music access: who has none, and who can give it. Refused with another account: which one
    /// to pick. A name is the node's word for that very key only, on one short line.
    #[test]
    fn a_refusal_names_the_accounts() {
        let denied = |user: &str, name: &str| SignInStatus {
            status: "denied".into(),
            user: Some(user.into()),
            approver: Some(Face {
                id: user.into(),
                name: name.into(),
            }),
            ..Default::default()
        };
        assert_eq!(
            accepted(&denied(ANNA, "Anna"), &olgas(), ANNA).unwrap_err(),
            "Anna has no music access on this node. Olga can give it in Settings › This node"
        );
        let e = accepted(&denied(ANNA, "Anna"), &olgas(), OLGA).unwrap_err();
        assert_eq!(e, "You approved as Anna. Pick Olga in Pubky Ring and try again");
        assert_eq!(short(ANNA), "gujx…xexo");
        assert_eq!(short(&format!("pubky{ANNA}")), "gujx…xexo");
        let other = Face {
            id: OTTO.into(),
            name: "Olga".into(),
        };
        assert_eq!(name_of(Some(&other), OLGA), short(OLGA), "another key's name");
        let long = Face {
            id: OLGA.into(),
            name: format!("Ol\nga\u{202e}{}", "a".repeat(200)),
        };
        let name = name_of(Some(&long), OLGA);
        assert!(
            name.starts_with("Olgaaa") && name.chars().count() == 60,
            "{name:?}"
        );
    }
}
