//! Accounts on the node, per person (STEWARD-BUNDLED-HOMESERVER.md, step 3): the owner and
//! listeners. Everyone signs in with Pubky Ring (`/v1/auth/pubky/start|poll`):
//! - the **owner** (the node's own Pubky identity) gets a browser session of their own (`pmo_…`,
//!   kept only as its hash, ended by Log out); apps and integrations keep using the node's API
//!   token, which a browser may still be given by hand;
//! - a **listener** (someone in People with music access, `people::may_use_music`) gets a
//!   personal token, kept only as its hash. It opens the shared library, search, sources and the
//!   zones the owner allows; settings, People, the homeserver, sources' sign-ins and the
//!   library's folders stay the owner's. Taking music access away (People) stops the token at
//!   once.
//!
//! Each request carries a [`Caller`] (an extension) for handlers that care who is asking.
//! A listener's own bookmarks live on their own homeserver, through the grant they give the
//! node (personal.rs, `/v1/me/homeserver`). Their own playlists and history come later; until
//! then a listener's writes to those are refused.

use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use axum::extract::State;
use axum::http::{Method, StatusCode};
use axum::Json;
use pm_zones::FetchLimit;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// The listeners' personal tokens (their hashes). This node's own, like the owner's sessions:
/// never in a backup, and a restore keeps the list the node has (`backup::NODE_OWN`), so a
/// sign-in that ended stays ended and one made since the backup keeps working.
pub(crate) const TOKENS: &str = "accounts.tokens";
pub(crate) const OWNER_SESSIONS: &str = "accounts.owner_sessions";
/// The owner's devices (the desktop and Android app), signed in with Pubky Ring: tokens with the
/// same `pmo_` start as browser sessions, kept apart so a browser's Log out and the browsers' cap
/// leave them. Make a new token and a change of the node's identity end them too.
pub(crate) const DEVICE_SESSIONS: &str = "accounts.device_sessions";
/// Browser sessions of the owner kept at once; the oldest goes first.
const OWNER_SESSIONS_CAP: usize = 20;
/// Devices of the owner kept at once (an app signing in again and again, say reinstalled).
const DEVICE_SESSIONS_CAP: usize = 50;
// Room for more devices than browsers: a device signs in once and stays
const _: () = assert!(DEVICE_SESSIONS_CAP > OWNER_SESSIONS_CAP);
/// A hash of the API token the owner's browser sessions were made under: one changed in the config
/// ends them at the next start, as Make a new token does.
/// Never in a backup (`backup::NODE_OWN`).
pub(crate) const OWNER_SESSIONS_TOKEN: &str = "accounts.owner_sessions_token";
/// The start of an owner's browser session token.
pub const OWNER_PREFIX: &str = "pmo_";
const ZONES: &str = "accounts.listener_zones";
/// The hashes of this node's own sign-ins found in saved queues at a start whose cleaning didn't
/// finish: still counted as this node's own when the queues are looked at again, after the
/// sign-ins themselves have ended (`clean_saved_queues`). This node's only, never in a backup
/// (`backup::NODE_OWN`): a hash of the API token is a way to guess a short one offline.
pub(crate) const QUEUE_CLEANUP_PENDING: &str = "accounts.queue_cleanup_pending";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Owner,
    Listener,
    /// An app the owner gave an app password (app_passwords.rs): plays, controls zones and
    /// browses as the owner, and nothing else (`access.rs`).
    App,
    /// A party guest (party.rs): adds songs to one party, nothing else.
    Guest,
}

/// Who made a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    pub role: Role,
    /// Their public key (z32), when known.
    pub key: Option<String>,
}

/// Whose streaming sign-ins a request or a queue item uses (TASK-per-person-service-accounts):
/// each person plays with their own TIDAL, Qobuz, Spotify… account, never anyone else's.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Who {
    /// The owner: the node's sign-ins, under the keys they always had (nothing moved).
    Owner,
    /// A listener (their z32 key): their own sign-ins, under `person.<key>.<setting>`.
    Listener(String),
    /// A listener playing through the node's sign-ins (the admin's source policy, [`source_policy`]):
    /// the same person for everything of their own (play order, preferences, who queued what), but
    /// their TIDAL, Qobuz and Spotify are the node's ([`SIGNIN_KEYS`]). Only the paths that *use* an
    /// account get this ([`Who::resolved`]); signing in and out always act on their own.
    ListenerOnNode(String),
    /// No one with sign-ins: a party guest, a LAN controller, an item queued by someone the node
    /// can't name. Nothing that needs a sign-in plays for them.
    Nobody,
}

/// Where listeners' own settings start: `person.<key>.<setting>`.
pub const PERSON_PREFIX: &str = "person.";

/// The node admin's choice of whose streaming sign-ins listeners play with (owner, 2026-11-03: "can we
/// have both and node admin can set if user use node or own sources").
pub const SOURCE_POLICY_KEY: &str = "sources.policy";
/// A listener's own choice under [`SourcePolicy::Choice`]: `node` (the default) or `own`.
pub const SOURCE_USE_KEY: &str = "sources.use";

/// Whose sign-ins listeners play TIDAL, Qobuz and Spotify with. The owner always plays with the
/// node's: theirs are the node's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SourcePolicy {
    /// Everyone plays through the node's sign-ins; listeners can't sign in to their own.
    Node,
    /// Each person signs in to their own (how it was since per-person accounts, the default).
    #[default]
    Own,
    /// The node's by default; each listener may switch to their own.
    Choice,
}

impl SourcePolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            SourcePolicy::Node => "node",
            SourcePolicy::Own => "own",
            SourcePolicy::Choice => "choice",
        }
    }
    pub fn parse(s: &str) -> Option<SourcePolicy> {
        match s {
            "node" => Some(SourcePolicy::Node),
            "own" => Some(SourcePolicy::Own),
            "choice" => Some(SourcePolicy::Choice),
            _ => None,
        }
    }
}

/// The node's source policy. A node that never set one keeps playing as it did: [`SourcePolicy::Own`].
pub fn source_policy(lib: &pm_library::Library) -> SourcePolicy {
    lib.get_setting(SOURCE_POLICY_KEY)
        .ok()
        .flatten()
        .and_then(|v| SourcePolicy::parse(&v))
        .unwrap_or(SourcePolicy::Own)
}

/// A listener's own choice, as saved (the default `node` when they never chose).
pub fn listener_use(lib: &pm_library::Library, key: &str) -> &'static str {
    match Who::Listener(key.to_string()).get(lib, SOURCE_USE_KEY).as_deref() {
        Some("own") => "own",
        _ => "node",
    }
}

/// Whether a listener plays through the node's sign-ins now.
pub fn plays_on_node(lib: &pm_library::Library, key: &str) -> bool {
    match source_policy(lib) {
        SourcePolicy::Node => true,
        SourcePolicy::Own => false,
        SourcePolicy::Choice => listener_use(lib, key) == "node",
    }
}

/// The settings that hold a streaming sign-in for TIDAL, Qobuz and Spotify (and the sign-in way
/// picked): what [`Who::ListenerOnNode`] reads and refreshes at the node's keys.
pub const SIGNIN_KEYS: &[&str] = &[
    "tidal.user",
    "tidal.unofficial",
    "qobuz.unofficial",
    "spotify.user",
    "tidal.signin_way",
    "qobuz.signin_way",
    "spotify.signin_way",
];

tokio::task_local! {
    /// Who the request being answered is from (set around every handler by the middleware).
    pub static ASKING: Who;
}

/// Who is asking, for catalogue reads that use a streaming sign-in (search, item pages): the
/// request's person, resolved for the node's source policy ([`Who::resolved`]). Outside a request it fails closed: nobody's account (the services' own app
/// tokens at most), so a task that lost its request never borrows the owner's; work done for the
/// owner in the background says so ([`as_owner`]). Plays and sign-ins never use this: they take
/// their person explicitly.
pub fn asking() -> Who {
    ASKING.try_with(Who::clone).unwrap_or(Who::Nobody)
}

/// Runs `f` for the person asking now, in a task of its own: `tokio::spawn` alone would leave
/// the request's person behind.
pub fn spawn_asking<F>(f: F) -> tokio::task::JoinHandle<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    tokio::spawn(ASKING.scope(asking(), f))
}

/// A sign-in at a streaming service that a listener started finishes only in the browser that
/// started it (or by that listener pasting the address): otherwise a listener could start one and
/// have the owner (or another listener) approve it, binding that person's account to their own.
/// The owner's need no binding: theirs can only become the owner's own sign-in.
pub fn login_binding(service: &str, who: &Who) -> Option<(String, String)> {
    if who.is_owner() {
        return None;
    }
    let value = crate::tidal::random_urlsafe(24);
    let header = format!("pm_login_{service}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900");
    Some((value, header))
}

/// How a streaming sign-in arrives back at the node.
pub enum LoginFinish {
    /// The service sent the browser to the callback: its cookies.
    Browser(axum::http::HeaderMap),
    /// Someone pasted the address the service sent them to.
    Pasted(Who),
}

/// Whether a sign-in may finish this way (see [`login_binding`]).
pub fn check_login(
    service: &str,
    started_by: &Who,
    binding: Option<&str>,
    finish: &LoginFinish,
) -> Result<(), ApiError> {
    if started_by.is_owner() {
        return Ok(());
    }
    let ok = match finish {
        LoginFinish::Pasted(w) => w == started_by,
        LoginFinish::Browser(h) => {
            let want = format!("pm_login_{service}=");
            let cookie = h
                .get_all(axum::http::header::COOKIE)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(';'))
                .find_map(|c| c.trim().strip_prefix(&want).map(str::to_string));
            binding
                .zip(cookie.as_deref())
                .is_some_and(|(a, b)| crate::state::same_secret(a, b))
        }
    };
    ok.then_some(()).ok_or_else(|| {
        ApiError::bad_request("This sign-in was started in another browser: start it again here")
    })
}

/// Runs `f` as the owner: the node's own background work that uses the owner's sign-ins.
pub async fn as_owner<F: std::future::Future>(f: F) -> F::Output {
    ASKING.scope(Who::Owner, f).await
}

/// Deletes every person's copy of a setting (the owner's and each listener's): a node-wide app
/// changed, so the sign-ins made with the old one go.
pub fn forget_everyones(lib: &pm_library::Library, base: &str) -> Result<(), ApiError> {
    lib.delete_setting(base)?;
    for (k, _) in lib.settings_with_prefix(PERSON_PREFIX)? {
        if k.ends_with(&format!(".{base}")) {
            lib.delete_setting(&k)?;
        }
    }
    Ok(())
}

impl Who {
    /// The person making a request.
    pub fn of(c: &Caller) -> Who {
        match (c.role, &c.key) {
            // An app password's plays and collections are the owner's
            (Role::Owner | Role::App, _) => Who::Owner,
            (Role::Listener, Some(k)) => Who::Listener(k.clone()),
            _ => Who::Nobody,
        }
    }

    /// The person a queue item plays for: who queued it; the owner's own items carry no one and
    /// no fetch limit, anyone else's an item someone queued without an account does.
    pub fn of_item(it: &pm_zones::QueueItem) -> Who {
        match &it.by {
            Some(k) => Who::Listener(k.clone()),
            None if it.limit.is_some() => Who::Nobody,
            None => Who::Owner,
        }
    }

    /// [`Who::of_item`], checked against People: a listener whose music access was taken away
    /// plays nothing with their sign-ins any more, items queued before included.
    pub fn of_item_in(it: &pm_zones::QueueItem, lib: &pm_library::Library) -> Who {
        match Who::of_item(it) {
            Who::Listener(k) if !crate::people::listed_for_music(lib, &k) => Who::Nobody,
            w => w.resolved(lib),
        }
    }

    /// The person whose account a play, a stream or a catalogue read uses, under the node's source
    /// policy: a listener who plays through the node's sign-ins becomes [`Who::ListenerOnNode`];
    /// everyone else is unchanged. Signing in, out and a person's own status never resolve: they
    /// act on the caller's own sign-ins.
    pub fn resolved(self, lib: &pm_library::Library) -> Who {
        match self {
            Who::Listener(k) if plays_on_node(lib, &k) => Who::ListenerOnNode(k),
            w => w,
        }
    }

    /// The person themselves, for their own sign-ins and settings: undoes [`Who::resolved`].
    pub fn own(&self) -> Who {
        match self {
            Who::ListenerOnNode(k) => Who::Listener(k.clone()),
            w => w.clone(),
        }
    }

    /// What a queue item records about who queued it.
    pub fn by(&self) -> Option<String> {
        match self {
            Who::Listener(k) | Who::ListenerOnNode(k) => Some(k.clone()),
            _ => None,
        }
    }

    pub fn is_owner(&self) -> bool {
        *self == Who::Owner
    }

    /// A name for this person in cache keys: `owner`, a listener's key, `node:<key>` for a listener
    /// on the node's sign-ins, or `nobody`. The caches keyed by it hold what an account answered
    /// (search, item pages, Home, streams), so a listener on the node's sign-ins and the same
    /// listener on their own never share an entry: a switch never shows one account's answers as
    /// the other's.
    pub fn tag(&self) -> String {
        match self {
            Who::Owner => "owner".into(),
            Who::Listener(k) => k.clone(),
            Who::ListenerOnNode(k) => format!("node:{k}"),
            Who::Nobody => "nobody".into(),
        }
    }

    /// This person's copy of a setting: the owner's is `base` itself, a listener's
    /// `person.<key>.<base>`; a listener on the node's sign-ins reads and refreshes those at the
    /// node's keys and everything else at their own; none for [`Who::Nobody`].
    pub fn setting(&self, base: &str) -> Option<String> {
        match self {
            Who::Owner => Some(base.to_string()),
            Who::ListenerOnNode(_) if SIGNIN_KEYS.contains(&base) => Some(base.to_string()),
            Who::Listener(k) | Who::ListenerOnNode(k) => Some(format!("{PERSON_PREFIX}{k}.{base}")),
            Who::Nobody => None,
        }
    }

    /// Reads this person's copy of a setting.
    pub fn get(&self, lib: &pm_library::Library, base: &str) -> Option<String> {
        lib.get_setting(&self.setting(base)?).ok().flatten()
    }

    /// Writes (or with `None` removes) this person's copy of a setting; refused for
    /// [`Who::Nobody`], and a write for a listener no longer in People with music access: a
    /// sign-in still on the way when they were removed (the service answering later, a token
    /// refresh) never lands again. Checked under the caller's library guard, the one People and
    /// [`forget_person`] write under.
    pub fn put(&self, lib: &pm_library::Library, base: &str, value: Option<&str>) -> Result<(), ApiError> {
        let Some(key) = self.setting(base) else {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "sign in to the node first: sign-ins are kept per person",
            ));
        };
        if let (Who::Listener(k) | Who::ListenerOnNode(k), Some(_)) = (self, value) {
            if !crate::people::listed_for_music(lib, k) {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "you no longer have music access on this node",
                ));
            }
        }
        // A sign-in at a service: only an account that is nobody else's here
        let mut tidal_account = None;
        if let Some((service, _)) = ACCOUNT_KEYS.iter().find(|(_, keys)| keys.contains(&base)) {
            if let Some(account) = value.and_then(|v| account_of(v, *service == TIDAL)) {
                self.account_free(lib, base, &account)?;
                tidal_account = (*service == TIDAL).then_some(account);
            }
        }
        // (what ends below reads the people list: one that can't be read stops the write here, not
        // after it)
        if tidal_account.is_some() {
            crate::people::listed_keys(lib)?;
        }
        match value {
            Some(v) => lib.set_setting(&key, v)?,
            None => {
                lib.delete_setting(&key)?;
            }
        }
        // The account is someone's here now: a pasted sign-in that only claimed it ends. The sign-in
        // is kept either way: a claim that could not be ended is ended by its own next renewal
        if let Some(account) = tidal_account {
            if let Err(e) = crate::tidal_unofficial::end_claims_on(lib, self, &account) {
                tracing::warn!(
                    "a pasted TIDAL sign-in claiming a kept account was not ended: {}",
                    e.message
                );
            }
        }
        Ok(())
    }
}

/// The settings that hold a person's signed-in account at a service, by the service's name: one
/// account is one person's on a node ([`Who::account_free`]).
const ACCOUNT_KEYS: &[(&str, &[&str])] = &[
    (TIDAL, &["tidal.user", "tidal.unofficial"]),
    ("Spotify", &["spotify.user"]),
];

const TIDAL: &str = "TIDAL";

/// What someone other than the owner is told when a service did not say whose account a sign-in
/// is for: it is not kept, because it can't be held to [`Who::account_free`].
pub(crate) fn account_unknown(service: &str) -> ApiError {
    ApiError::new(
        StatusCode::BAD_GATEWAY,
        format!("{service} didn't say whose account this is, so the sign-in was not kept. Try again."),
    )
}

/// The account a stored sign-in is for, as its service names it: for TIDAL (`tidal`) the account
/// its token names (`uid`), which a sign-in kept without an id has too; else `user_id` of the
/// sign-in or of its `session`.
fn account_of(stored: &str, tidal: bool) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(stored).ok()?;
    // A pasted TIDAL sign-in TIDAL never vouched for holds nothing yet (tidal_unofficial.rs)
    if v["session"]["unconfirmed"].as_bool() == Some(true) {
        return None;
    }
    let named = |v: &serde_json::Value| match v {
        serde_json::Value::String(s) => account_id_of(s, tidal),
        serde_json::Value::Number(n) => account_id_of(&n.to_string(), tidal),
        _ => None,
    };
    // TIDAL's token names its account itself: that counts before what was written next to it
    let from_token = || {
        let token = v["access_token"]
            .as_str()
            .or(v["session"]["access_token"].as_str())
            .filter(|_| tidal)?;
        named(&crate::tidal::jwt_claims(token)["uid"])
    };
    from_token()
        .or_else(|| named(&v["user_id"]))
        .or_else(|| named(&v["session"]["user_id"]))
}

/// A TIDAL account id written one way, so that the same account compares equal however TIDAL or
/// a pasted sign-in wrote it: without spaces around it, and the number without leading zeros.
pub(crate) fn account_id(raw: &str) -> Option<String> {
    account_id_of(raw, true)
}

/// An account id without spaces around it; a TIDAL one (`tidal`, a number) also without leading
/// zeros. Other services' ids are text and compare as they are.
fn account_id_of(raw: &str, tidal: bool) -> Option<String> {
    let id = raw.trim();
    if id.is_empty() {
        return None;
    }
    if tidal && id.bytes().all(|b| b.is_ascii_digit()) {
        let n = id.trim_start_matches('0');
        return Some(if n.is_empty() { "0" } else { n }.to_string());
    }
    Some(id.to_string())
}

impl Who {
    /// Whether someone the owner added may keep a sign-in with `account` under `base` (one of
    /// [`ACCOUNT_KEYS`]): yes when it is the account they are signed in with already, or one
    /// that is not the owner's and no other person's on this node. Each person plays with their
    /// own account; an account is shared through the node's sign-ins (the owner's choice in
    /// Settings), not by a second person signing in with it. The owner's own sign-ins are not
    /// checked. Under the caller's library guard, as [`Who::put`]. A sign-in whose account the
    /// service did not name can't be checked: the sign-in handlers refuse those for anyone but
    /// the owner ([`account_unknown`]).
    pub(crate) fn account_free(
        &self,
        lib: &pm_library::Library,
        base: &str,
        account: &str,
    ) -> Result<(), ApiError> {
        let Who::Listener(me) = self else {
            return Ok(());
        };
        let Some((service, keys)) = ACCOUNT_KEYS.iter().find(|(_, keys)| keys.contains(&base)) else {
            return Ok(());
        };
        let tidal = *service == TIDAL;
        let Some(account) = account_id_of(account, tidal) else {
            return Ok(());
        };
        // (a sign-in that can't be read is an error, not "nobody's": nothing is kept then)
        let held = |setting: String| -> Result<bool, ApiError> {
            Ok(lib
                .get_setting(&setting)?
                .as_deref()
                .and_then(|j| account_of(j, tidal))
                .is_some_and(|theirs| theirs == account))
        };
        let holds = |key: Option<&str>| -> Result<bool, ApiError> {
            for b in keys.iter() {
                let setting = match key {
                    Some(key) => format!("{PERSON_PREFIX}{key}.{b}"),
                    None => b.to_string(),
                };
                if held(setting)? {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        if holds(Some(me))? {
            return Ok(());
        }
        let mut taken = holds(None)?;
        for other in crate::people::listed_keys(lib)? {
            if taken {
                break;
            }
            taken = other != *me && holds(Some(&other))?;
        }
        if taken {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                format!(
                    "This {service} account is already signed in on this node for someone else. \
                     Sign in with your own account. To share the owner's, the owner can let \
                     everyone play through the node's sign-ins (Settings)."
                ),
            ));
        }
        Ok(())
    }
}

/// A listener's token, as the node keeps it: the hash only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersonToken {
    pub hash: String,
    pub key: String,
    pub created_at: i64,
    /// What signed in, as it named itself (its browser and system, or the app): for the list of
    /// sign-ins in Settings. None for a sign-in made before the node kept it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// It did not sign in from the node's own network: through remote access, a tunnel or a
    /// proxy, or from a public address.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remote: bool,
    /// The day it was last used (unix seconds at that UTC day's start), written once a day at
    /// most. None until it is used after the node began keeping it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used: Option<i64>,
}

/// What a new sign-in is: said when it starts (`/v1/auth/pubky/start`), kept with it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NewSignIn {
    /// One of the owner's apps (a device sign-in, which a browser's Log out leaves), not a
    /// browser session.
    pub device: bool,
    /// [`PersonToken::label`].
    pub label: Option<String>,
    /// [`PersonToken::remote`].
    pub remote: bool,
}

impl NewSignIn {
    /// From the request that starts a sign-in: its `User-Agent`, and how it reached the node.
    pub fn of(user_agent: Option<&str>, device: bool, remote: bool) -> Self {
        Self {
            device,
            label: user_agent.and_then(label_of),
            remote,
        }
    }
}

/// A short name for what a `User-Agent` says it is: `Firefox on Linux`, `Safari on iPhone`,
/// `Odeion app 0.2.4`. None when it names nothing known. Shown as what the sign-in says about
/// itself, never trusted for anything.
pub fn label_of(user_agent: &str) -> Option<String> {
    let ua = user_agent;
    // The app (desktop and Android): its own client's name, then its version
    for app in ["pubky-music-desktop/", "odeion/"] {
        if let Some(v) = ua.strip_prefix(app) {
            let v: String = v
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .take(16)
                .collect();
            return Some(format!("Odeion app {v}").trim_end().to_string());
        }
    }
    let system = if ua.contains("Android") {
        "Android"
    } else if ua.contains("iPhone") {
        "iPhone"
    } else if ua.contains("iPad") {
        "iPad"
    } else if ua.contains("Windows") {
        "Windows"
    } else if ua.contains("Mac OS X") || ua.contains("Macintosh") {
        "Mac"
    } else if ua.contains("CrOS") {
        "ChromeOS"
    } else if ua.contains("Linux") {
        "Linux"
    } else {
        ""
    };
    // The order matters: Edge and Opera also say Chrome, and Chrome also says Safari
    let browser = if ua.contains("Firefox/") || ua.contains("FxiOS/") {
        "Firefox"
    } else if ua.contains("Edg/") || ua.contains("EdgA/") || ua.contains("EdgiOS/") {
        "Edge"
    } else if ua.contains("OPR/") {
        "Opera"
    } else if ua.contains("Chrome/") || ua.contains("CriOS/") || ua.contains("Chromium/") {
        "Chrome"
    } else if ua.contains("Safari/") {
        "Safari"
    } else {
        ""
    };
    match (browser, system) {
        ("", "") => None,
        (b, "") => Some(b.to_string()),
        ("", sys) => Some(format!("A browser on {sys}")),
        (b, sys) => Some(format!("{b} on {sys}")),
    }
}

/// Which list a sign-in is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInKind {
    /// One of the owner's browsers (Log out ends it).
    Browser,
    /// One of the owner's apps.
    App,
    /// A sign-in of someone with music access (their browser or app).
    Person,
}

/// A sign-in as Settings lists it: never the token or its hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignIn {
    /// Names it in `DELETE …/sign-ins/{id}`: made from the kept hash, so sign-ins made before
    /// the node listed them have one too.
    pub id: String,
    pub kind: SignInKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub remote: bool,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used: Option<i64>,
    /// The one this request came with.
    pub current: bool,
}

/// The id a sign-in is listed under: a hash of its kept hash (which says nothing about the token).
fn sign_in_id(hash: &str) -> String {
    blake3::hash(format!("odeion sign-in {hash}").as_bytes()).to_hex()[..16].to_string()
}

fn listed(t: &PersonToken, kind: SignInKind, current: Option<&str>) -> SignIn {
    SignIn {
        id: sign_in_id(&t.hash),
        kind,
        label: t.label.clone(),
        remote: t.remote,
        created_at: t.created_at,
        last_used: t.last_used,
        current: current == Some(t.hash.as_str()),
    }
}

/// Whose sign-ins: the owner's (browsers and apps) or one person's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Whose {
    Owner,
    Person(String),
}

impl Whose {
    /// The caller's own.
    pub fn of(c: &Caller) -> Option<Whose> {
        match (c.role, &c.key) {
            (Role::Owner, _) => Some(Whose::Owner),
            (Role::Listener, Some(k)) => Some(Whose::Person(k.clone())),
            _ => None,
        }
    }

    fn lists(&self) -> &'static [(&'static str, SignInKind)] {
        match self {
            Whose::Owner => &[
                (OWNER_SESSIONS, SignInKind::Browser),
                (DEVICE_SESSIONS, SignInKind::App),
            ],
            Whose::Person(_) => &[(TOKENS, SignInKind::Person)],
        }
    }

    fn has(&self, t: &PersonToken) -> bool {
        match self {
            // Both owner lists hold only the loaded identity's (`retain_owner`)
            Whose::Owner => true,
            Whose::Person(k) => t.key == *k,
        }
    }

    fn revoke_usage(&self, s: &NodeState) {
        match self {
            Whose::Owner => s.usage.revoke_owner(),
            Whose::Person(k) => s.usage.revoke_listener(k),
        }
    }
}

/// Their sign-ins, newest first. `current`: the token this request came with, to mark it.
pub fn sign_ins(s: &NodeState, whose: &Whose, current: Option<&str>) -> Result<Vec<SignIn>, ApiError> {
    let current = current.map(hash);
    let lib = s.library.lock().expect("library poisoned");
    let mut out = Vec::new();
    for (list, kind) in whose.lists() {
        out.extend(
            load_checked(&lib, list)?
                .iter()
                .filter(|t| whose.has(t))
                .map(|t| listed(t, *kind, current.as_deref())),
        );
    }
    out.sort_by_key(|x| std::cmp::Reverse(x.created_at));
    Ok(out)
}

/// Ends one of their sign-ins by its listed id; whether there was one. Its token stops working at
/// once, and its usage insights end with it.
pub fn end_sign_in(s: &NodeState, whose: &Whose, id: &str) -> Result<bool, ApiError> {
    end_where(s, whose, |t| sign_in_id(&t.hash) == id).map(|ended| ended > 0)
}

/// Ends all of their sign-ins except the one with token `keep` (the one asking); how many ended.
/// For the owner this works whatever the API token is, and leaves the API token as it is.
pub fn end_sign_ins(s: &NodeState, whose: &Whose, keep: Option<&str>) -> Result<usize, ApiError> {
    let keep = keep.map(hash);
    end_where(s, whose, |t| keep.as_deref() != Some(t.hash.as_str()))
}

/// Ends those of their sign-ins that `ends` names; how many ended. Their lists change under one
/// hold of the library, and a list nothing ends in is not written.
fn end_where(s: &NodeState, whose: &Whose, ends: impl Fn(&PersonToken) -> bool) -> Result<usize, ApiError> {
    let mut ended = 0;
    let mut result = Ok(());
    {
        let lib = s.library.lock().expect("library poisoned");
        for (list, _) in whose.lists() {
            let goes = |t: &PersonToken| whose.has(t) && ends(t);
            let done = load_checked(&lib, list).and_then(|all| {
                let n = all.iter().filter(|t| goes(t)).count();
                if n > 0 {
                    update_in(&lib, list, |all| all.retain(|t| !goes(t)))?;
                    ended += n;
                }
                Ok(())
            });
            if result.is_ok() {
                result = done;
            }
        }
    }
    if ended > 0 {
        whose.revoke_usage(s);
    }
    result.map(|()| ended)
}

/// The start of today (UTC), in unix seconds.
fn today() -> i64 {
    now().div_euclid(86_400) * 86_400
}

/// Writes that the sign-in with `hash` in `list` was used on `today`; whether the list says so
/// now. Never an error: a request is not refused because the day could not be written.
fn used_today(s: &NodeState, list: &str, hash: &str, today: i64) -> bool {
    let lib = s.library.lock().expect("library poisoned");
    let Ok(mut all) = load_checked(&lib, list) else {
        return false;
    };
    let Some(t) = all.iter_mut().find(|t| t.hash == hash) else {
        return false;
    };
    if t.last_used == Some(today) {
        return true;
    }
    t.last_used = Some(today);
    // The set of sign-ins is the same: no `sign_ins_changed`
    lib.set_setting(list, &serde_json::to_string(&all).expect("serializes"))
        .is_ok()
}

fn hash(token: &str) -> String {
    blake3::hash(token.as_bytes()).to_hex().to_string()
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn load(s: &NodeState, setting: &str) -> Vec<PersonToken> {
    s.library
        .lock()
        .expect("library poisoned")
        .get_setting(setting)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default()
}

/// Cleanup and token mutations must distinguish an empty store from an unreadable one.
fn load_checked(lib: &pm_library::Library, setting: &str) -> Result<Vec<PersonToken>, ApiError> {
    let Some(json) = lib.get_setting(setting)? else {
        return Ok(Vec::new());
    };
    serde_json::from_str(&json).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read sign-in store: {e}"),
        )
    })
}

/// Changes a token list in place: read and saved under one hold of the library, so two changes
/// at once (a log in while Make a new token ends every session) can't bring ended ones back.
fn update<R>(
    s: &NodeState,
    setting: &str,
    f: impl FnOnce(&mut Vec<PersonToken>) -> R,
) -> Result<R, ApiError> {
    update_in(&s.library.lock().expect("library poisoned"), setting, f)
}

/// [`update`] with the library already held.
fn update_in<R>(
    lib: &pm_library::Library,
    setting: &str,
    f: impl FnOnce(&mut Vec<PersonToken>) -> R,
) -> Result<R, ApiError> {
    let mut all = load_checked(lib, setting)?;
    let r = f(&mut all);
    lib.set_setting(setting, &serde_json::to_string(&all).expect("serializes"))?;
    if [TOKENS, OWNER_SESSIONS, DEVICE_SESSIONS].contains(&setting) {
        sign_ins_changed();
    }
    Ok(r)
}

/// What [`OWNER_SESSIONS_TOKEN`] keeps: a hash of the API token in use (none: of nothing).
fn token_mark(s: &NodeState) -> String {
    hash(&s.token().unwrap_or_default())
}

fn load_tokens(s: &NodeState) -> Vec<PersonToken> {
    load(s, TOKENS)
}

/// A new personal token for `key` (returned once; the node keeps its hash).
pub fn mint(s: &NodeState, key: &str) -> Result<String, ApiError> {
    mint_as(s, key, &NewSignIn::default())
}

/// [`mint`], keeping what the sign-in said it is.
pub fn mint_as(s: &NodeState, key: &str, what: &NewSignIn) -> Result<String, ApiError> {
    let key = key.trim_start_matches("pubky").to_string();
    let token = format!("pml_{}", crate::tidal::random_urlsafe(32));
    let mut evicted = false;
    let done = update(s, TOKENS, |all| {
        // A person signing in again on another device keeps their other sessions; at most 10
        let mine: Vec<usize> = all
            .iter()
            .enumerate()
            .filter(|(_, t)| t.key == key)
            .map(|(i, _)| i)
            .collect();
        if mine.len() >= 10 {
            all.remove(mine[0]);
            evicted = true;
        }
        all.push(PersonToken {
            hash: hash(&token),
            key: key.clone(),
            created_at: now(),
            label: what.label.clone(),
            remote: what.remote,
            last_used: None,
        });
    });
    // Their oldest session ended: a request let in with it changes no usage insights (usage.rs),
    // also when the write failed after
    if evicted {
        s.usage.revoke_listener(&key);
    }
    done?;
    Ok(token)
}

/// A new browser session for the owner (key `key`), from a Pubky Ring sign-in: returned once,
/// the node keeps its hash. At most `OWNER_SESSIONS_CAP`; the oldest goes first.
pub fn mint_owner(s: &NodeState, key: &str) -> Result<String, ApiError> {
    mint_owner_as(s, key, &NewSignIn::default())
}

/// A sign-in for the owner, a browser's or (`what.device`) an app's, keeping what it said it is.
pub fn mint_owner_as(s: &NodeState, key: &str, what: &NewSignIn) -> Result<String, ApiError> {
    if what.device {
        mint_owners(s, key, DEVICE_SESSIONS, DEVICE_SESSIONS_CAP, what)
    } else {
        mint_owners(s, key, OWNER_SESSIONS, OWNER_SESSIONS_CAP, what)
    }
}

/// A sign-in for one of the owner's devices (the app), from a Pubky Ring sign-in the owner
/// approved: as [`mint_owner`], in the devices' own list (`DEVICE_SESSIONS`).
pub fn mint_device(s: &NodeState, key: &str) -> Result<String, ApiError> {
    let what = NewSignIn {
        device: true,
        ..Default::default()
    };
    mint_owner_as(s, key, &what)
}

/// `token`, `key`'s, into `all`, within `cap` (the oldest goes first); whether one went.
fn remember(all: &mut Vec<PersonToken>, key: &str, token: &str, cap: usize, what: &NewSignIn) -> bool {
    let mut evicted = false;
    while all.len() >= cap {
        all.remove(0);
        evicted = true;
    }
    all.push(PersonToken {
        hash: hash(token),
        key: key.to_string(),
        created_at: now(),
        label: what.label.clone(),
        remote: what.remote,
        last_used: None,
    });
    evicted
}

fn mint_owners(
    s: &NodeState,
    key: &str,
    list: &str,
    cap: usize,
    what: &NewSignIn,
) -> Result<String, ApiError> {
    let token = format!("{OWNER_PREFIX}{}", crate::tidal::random_urlsafe(32));
    let key = key.trim_start_matches("pubky").to_string();
    let lib = s.library.lock().expect("library poisoned");
    let mut evicted = false;
    let made = update_in(&lib, list, |all| {
        // Still the node's identity, checked under the same hold as the cleanup when it takes on
        // another one (`keep_current_owner_sessions`), so no session of the old one slips past it
        let current = s
            .sync_handle()
            .is_some_and(|h| h.z32().trim_start_matches("pubky") == key);
        if current {
            evicted = remember(all, &key, &token, cap, what);
        }
        current
    });
    // The oldest browser session or device sign-in ended: its usage insights end too, also when
    // a write failed after
    if evicted {
        s.usage.revoke_owner();
    }
    let made = made?;
    if made {
        lib.set_setting(OWNER_SESSIONS_TOKEN, &token_mark(s))?;
    }
    drop(lib);
    if !made {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the node is signed in as someone else now: log in again",
        ));
    }
    Ok(token)
}

/// The answer to an owner's browser session while the node has no Pubky identity loaded (503, not
/// the 401 that makes the page log in again: the session works again once the identity is).
pub const IDENTITY_NOT_LOADED: &str = "this node couldn't load its Pubky identity (its homeserver didn't answer when it started), and browser sessions wait for it: restart the node once the homeserver answers. Until then the node's API token logs in";

/// An owner's browser session or device sign-in that is still open, for `owner`: the identity the
/// node has loaded now (a node signed in as someone else no longer lets the old owner's in).
fn owner_session(s: &NodeState, token: &str, owner: &str) -> bool {
    owner_session_list(s, token, owner).is_some()
}

/// The list an open owner sign-in is in ([`owner_session`]).
fn owner_session_list(s: &NodeState, token: &str, owner: &str) -> Option<&'static str> {
    let h = hash(token);
    [OWNER_SESSIONS, DEVICE_SESSIONS]
        .into_iter()
        .find(|list| load(s, list).iter().any(|t| t.hash == h && t.key == owner))
}

/// The node took on the identity `owner` (restored at start, or a log in renewed or changed it):
/// browser sessions and device sign-ins of any other identity end, so none can come back later.
pub fn keep_owner_sessions_of(s: &NodeState, owner: &str) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let r = retain_owner(&lib, owner);
    drop(lib);
    settle_retain(s, r)
}

/// [`keep_owner_sessions_of`] for the identity the node has loaded now, read under the library's
/// hold and kept while the lists change (library before identity, as a sign-in mints): an
/// identity change that took effect meanwhile can't be undone by an earlier one's cleanup, which
/// would end the newer identity's sessions. No identity loaded: nothing ends here.
pub fn keep_current_owner_sessions(s: &NodeState) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let identity = s.sync.lock().expect("sync lock");
    let Some(owner) = identity.as_ref().map(|h| h.z32().to_string()) else {
        return Ok(());
    };
    let r = retain_owner(&lib, &owner);
    // The usage lock is taken before the identity's when sessions are revoked: both are let go
    // first
    drop(identity);
    drop(lib);
    settle_retain(s, r)
}

/// What [`retain_owner`] did: whether any session ended, and each list's write.
type Retained = (bool, Result<(), ApiError>, Result<(), ApiError>);

/// Keep only `owner`'s browser sessions and device sign-ins.
fn retain_owner(lib: &pm_library::Library, owner: &str) -> Retained {
    let owner = owner.trim_start_matches("pubky");
    let mut ended = false;
    let browsers = update_in(lib, OWNER_SESSIONS, |all| {
        let before = all.len();
        all.retain(|t| t.key == owner);
        ended |= all.len() < before;
    });
    let devices = update_in(lib, DEVICE_SESSIONS, |all| {
        let before = all.len();
        all.retain(|t| t.key == owner);
        ended |= all.len() < before;
    });
    (ended, browsers, devices)
}

fn settle_retain(s: &NodeState, (ended, browsers, devices): Retained) -> Result<(), ApiError> {
    // A browser session or a device sign-in ended: its usage insights end too, also when a write
    // failed after
    if ended {
        s.usage.revoke_owner();
    }
    browsers?;
    devices
}

/// Ends one owner's browser session (Log out); whether it was open. Also while the node has no
/// identity loaded, when the session is otherwise refused: Log out must still work then. A
/// device's sign-in is not a browser session: the page in the app forgets it, the app keeps it
/// (as with the API token), and `false` says so.
pub fn end_owner_session(s: &NodeState, token: &str) -> Result<bool, ApiError> {
    let h = hash(token);
    let mut ended = false;
    let done = update(s, OWNER_SESSIONS, |all| {
        let before = all.len();
        all.retain(|t| t.hash != h);
        ended = all.len() < before;
        ended
    });
    // Its usage insights end too, and a request let in with it changes nothing (usage.rs)
    if ended {
        s.usage.revoke_owner();
    }
    done
}

/// At start: the API token differs from the one the owner's browser sessions were made under (it
/// was changed in the config, `PM_TOKEN` or `[api] token`), so they end, as with Make a new token.
/// Whether any did.
pub fn end_sessions_of_an_old_token(s: &NodeState) -> Result<bool, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let mark = token_mark(s);
    let was = lib.get_setting(OWNER_SESSIONS_TOKEN).ok().flatten();
    let ended = match was.as_deref() {
        Some(w) if w != mark => {
            let browsers = update_in(&lib, OWNER_SESSIONS, |all| {
                let any = !all.is_empty();
                all.clear();
                any
            })?;
            let devices = update_in(&lib, DEVICE_SESSIONS, |all| {
                let any = !all.is_empty();
                all.clear();
                any
            })?;
            browsers || devices
        }
        _ => false,
    };
    if was.as_deref() != Some(mark.as_str()) {
        lib.set_setting(OWNER_SESSIONS_TOKEN, &mark)?;
    }
    drop(lib);
    if ended {
        s.usage.revoke_owner();
    }
    Ok(ended)
}

/// Ends every browser session and device sign-in of the owner (a new API token: the answer to a
/// leak). The app signs in again by itself, with one approval in Pubky Ring.
pub fn end_owner_sessions(s: &NodeState) -> Result<(), ApiError> {
    let browsers = update(s, OWNER_SESSIONS, Vec::clear);
    let devices = update(s, DEVICE_SESSIONS, Vec::clear);
    s.usage.revoke_owner();
    browsers?;
    devices
}

/// Whose token this is, when it is a listener's that still has music access.
fn listener_of(s: &NodeState, token: &str) -> Option<String> {
    if !token.starts_with("pml_") {
        return None;
    }
    let h = hash(token);
    let key = load_tokens(s).into_iter().find(|t| t.hash == h)?.key;
    crate::people::may_use_music(s, &key).then_some(key)
}

/// This listener token's active report membership, read with its authorization under one library
/// lock. `Some(None)` is a valid legacy membership; `None` means no matching token, no enabled
/// music membership, or unreadable state. A restore cannot put the token and roster reads on
/// opposite sides of a replacement. No roster lock: feedback also calls this inside an inbox write.
pub(crate) fn listener_report_membership(s: &NodeState, token: &str, key: &str) -> Option<Option<String>> {
    if !token.starts_with("pml_") || crate::state::same_secret(&s.token()?, token) {
        return None;
    }
    let key = key.trim_start_matches("pubky");
    let h = hash(token);
    let lib = s.library.lock().expect("library poisoned");
    let tokens: Vec<PersonToken> = serde_json::from_str(&lib.get_setting(TOKENS).ok()??).ok()?;
    if !tokens.iter().any(|t| t.hash == h && t.key == key) {
        return None;
    }
    let roster: crate::people::Roster =
        serde_json::from_str(&lib.get_setting(crate::people::SETTING).ok()??).ok()?;
    roster
        .people
        .into_iter()
        .find(|p| p.key == key && p.access.music() && p.music_enabled)
        .map(|p| p.reports)
}

/// The zones a listener may play on: the owner's list, or every zone when none is set
/// (`None`). "No zone" is a list that names no zone a node can have (`NO_ZONE`). A list that
/// can't be read, or isn't a list of zone ids, is an error: listeners are then kept off every
/// zone until the owner sets the list again, never let onto all of them.
pub fn listener_zones(s: &NodeState) -> Result<Option<Vec<String>>, ApiError> {
    let raw = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(ZONES)
        .map_err(|e| broken_zone_list(e.to_string()))?;
    let Some(j) = raw else {
        return Ok(None);
    };
    let zones: Vec<String> = serde_json::from_str(&j).map_err(|e| broken_zone_list(e.to_string()))?;
    Ok(Some(zones).filter(|v| !v.is_empty()))
}

/// The listener zone list can't be used: said once in the log, and to the owner on every read.
fn broken_zone_list(why: String) -> ApiError {
    static SAID: std::sync::Once = std::sync::Once::new();
    SAID.call_once(|| {
        tracing::warn!(
            "the listener zone list can't be read, so listeners get no zone until it is set again: {why}"
        )
    });
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("the listener zone list can't be read; set it again in People: {why}"),
    )
}

/// Why a listener can't sign in to their own service under [`SourcePolicy::Node`].
pub const NODE_SOURCES_ONLY: &str =
    "this node plays everyone's music through its own sign-ins (its owner chose so in Settings)";

/// Whether a listener may use this zone: the owner's list, or every zone when none is set; none
/// while the list can't be read.
pub(crate) fn zone_refusal(s: &NodeState, zone: &str) -> Option<&'static str> {
    // No zone has an empty id, and "no zone" is stored as a list of that one (`NO_ZONE`)
    if zone.is_empty() {
        return Some("the owner has not opened that zone to listeners");
    }
    match listener_zones(s) {
        Err(_) => Some("the owner's zone list can't be read"),
        // A listen-along group is open when every zone it plays for is (presence.rs)
        Ok(Some(allowed))
            if !allowed.iter().any(|z| z == zone)
                && !s
                    .presence
                    .sources(zone)
                    .is_some_and(|zs| zs.iter().all(|z| allowed.contains(z))) =>
        {
            Some("the owner has not opened that zone to listeners")
        }
        _ => None,
    }
}

/// Whether this caller may see and play on `zone`: the owner and an app password every zone; a
/// listener the zones the owner opened to listeners (every zone when none are chosen); a party
/// guest none.
pub fn may_use_zone(s: &NodeState, c: &Caller, zone: &str) -> bool {
    match c.role {
        Role::Owner | Role::App => true,
        Role::Listener => zone_refusal(s, zone).is_none(),
        Role::Guest => false,
    }
}

/// [`may_use_zone`] for the person asking now ([`asking`]).
pub(crate) fn asking_may_use_zone(s: &NodeState, zone: &str) -> bool {
    match asking() {
        Who::Owner => true,
        Who::Listener(_) | Who::ListenerOnNode(_) => zone_refusal(s, zone).is_none(),
        Who::Nobody => false,
    }
}

/// Whether a listener may make this request, by its path (`/v1/zones/kitchen/queue`). `None` =
/// yes; `Some(why)` = no. The router asks [`crate::access::decide`] with the route it matched;
/// this is the same answer for callers that hold a path.
pub fn listener_refusal(s: &NodeState, method: &Method, path: &str) -> Option<&'static str> {
    let listener = Caller {
        role: Role::Listener,
        key: None,
    };
    crate::access::decide_path(s, &listener, method, path)
}

/// [`caller`] for a request being let in: the sign-in or app password it came with is noted as
/// used today ([`PersonToken::last_used`]). The API token and party guests have no such note.
pub fn caller_seen(s: &NodeState, token: Option<&str>) -> Option<Caller> {
    let c = caller(s, token)?;
    if let Some(t) = token.filter(|t| !s.token().is_some_and(|api| crate::state::same_secret(&api, t))) {
        // Once a day per sign-in: the day already noted costs one look at a map, nothing else,
        // and a day that could not be written is tried again with the next request
        let (h, today) = (hash(t), today());
        let noted = s.sign_ins_seen.lock().expect("sign-ins seen").get(&h) == Some(&today);
        if !noted {
            let list = match (c.role, &c.key) {
                (Role::Owner, Some(key)) if t.starts_with(OWNER_PREFIX) => owner_session_list(s, t, key),
                (Role::Listener, _) => Some(TOKENS),
                _ => None,
            };
            let app = || {
                crate::app_passwords::of(s, t)
                    .is_some_and(|id| crate::app_passwords::used_today(s, &id, today))
            };
            let used = match list {
                Some(list) => used_today(s, list, &h, today),
                None => c.role == Role::App && app(),
            };
            if used {
                s.sign_ins_seen.lock().expect("sign-ins seen").insert(h, today);
            }
        }
    }
    Some(c)
}

/// The request's caller, from its token: the API token or an owner's browser session is the
/// owner; a listener's personal token is a listener. `None` = not signed in.
pub fn caller(s: &NodeState, token: Option<&str>) -> Option<Caller> {
    let owner_key = || s.sync_handle().map(|h| crate::sync::raw_key(h.z32()).to_string());
    let Some(api) = s.token() else {
        return Some(Caller {
            role: Role::Owner,
            key: owner_key(),
        });
    };
    let t = token?;
    if crate::state::same_secret(&api, t) {
        return Some(Caller {
            role: Role::Owner,
            key: owner_key(),
        });
    }
    if t.starts_with(OWNER_PREFIX) {
        // Only for the identity the node has loaded. Without one (its homeserver didn't answer at
        // start) no session is the owner: which identity is the owner then can't be told, and an
        // earlier owner's session must not come back. The API token still logs in meanwhile
        let key = owner_key()?;
        return owner_session(s, t, &key).then_some(Caller {
            role: Role::Owner,
            key: Some(key),
        });
    }
    if t.starts_with(crate::app_passwords::PREFIX) {
        return crate::app_passwords::of(s, t).map(|_| Caller {
            role: Role::App,
            key: None,
        });
    }
    if t.starts_with(crate::party::GUEST_PREFIX) {
        return crate::party::guest_of(s, t).map(|_| Caller {
            role: Role::Guest,
            key: None,
        });
    }
    listener_of(s, t).map(|key| Caller {
        role: Role::Listener,
        key: Some(key),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Me {
    pub role: Role,
    pub key: Option<String>,
    /// For a listener: the zones they may play on (`null` = all).
    pub zones: Option<Vec<String>>,
    /// What this caller may do here (`access::Capability`, in snake case): pages show and hide
    /// by it instead of guessing from the role.
    #[serde(default)]
    pub can: Vec<crate::access::Capability>,
    /// For a listener: whose node this is (z32 key and cached name when known).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_name: Option<String>,
}

/// `GET /v1/me`: who this token is.
pub(crate) async fn me(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
) -> ApiResult<Me> {
    let owner = (c.role == Role::Listener)
        .then(|| {
            s.sync_handle()
                .map(|h| h.z32().to_string())
                .or_else(|| s.test_owner_z32())
        })
        .flatten();
    let owner_name = owner.as_deref().and_then(|key| {
        s.hs_profile_cache
            .lock()
            .ok()
            .and_then(|cache| {
                cache
                    .get(key)
                    .and_then(|(_, v)| v.as_ref().map(|u| u.details.name.clone()))
            })
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
    });
    Ok(Json(Me {
        // A list that can't be read opens no zone; "no zone" is an empty list too
        zones: (c.role == Role::Listener)
            .then(|| match listener_zones(&s) {
                Ok(None) => None,
                Ok(stored) => Some(zones_shown(stored).zones),
                Err(_) => Some(Vec::new()),
            })
            .flatten(),
        can: crate::access::can(&s, &c),
        role: c.role,
        key: c.key,
        owner,
        owner_name,
    }))
}

/// `GET /v1/me/sign-ins`: the caller's own sign-ins on this node (the owner: their browsers and
/// apps; someone with music access: theirs), newest first, the one asking marked `current`.
pub(crate) async fn my_sign_ins(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    headers: axum::http::HeaderMap,
) -> ApiResult<Vec<SignIn>> {
    let whose = Whose::of(&c).ok_or_else(|| refused("sign-ins are kept per person"))?;
    let token = crate::bearer(&headers, &Default::default());
    Ok(Json(sign_ins(&s, &whose, token.as_deref())?))
}

/// `DELETE /v1/me/sign-ins/{id}`: end one of the caller's own sign-ins (404 when there is none
/// with that id).
pub(crate) async fn end_my_sign_in(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> ApiResult<serde_json::Value> {
    let whose = Whose::of(&c).ok_or_else(|| refused("sign-ins are kept per person"))?;
    if !end_sign_in(&s, &whose, &id)? {
        return Err(ApiError::not_found("no such sign-in"));
    }
    Ok(Json(serde_json::json!({"ended": 1})))
}

/// `DELETE /v1/me/sign-ins`: end every sign-in of the caller's own except the one asking (asked
/// with the API token: all of the owner's). The API token stays as it is.
pub(crate) async fn end_my_sign_ins(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    headers: axum::http::HeaderMap,
) -> ApiResult<serde_json::Value> {
    let whose = Whose::of(&c).ok_or_else(|| refused("sign-ins are kept per person"))?;
    let token = crate::bearer(&headers, &Default::default());
    let ended = end_sign_ins(&s, &whose, token.as_deref())?;
    Ok(Json(serde_json::json!({"ended": ended})))
}

/// `DELETE /v1/me/token`: Log out of this browser. A listener's token or an owner's browser
/// session stops working; the node's API token (given to this browser by hand) stays as it is,
/// for the apps that use it: the page forgets it. `ended` says whether a session was ended.
pub(crate) async fn sign_out(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    headers: axum::http::HeaderMap,
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> ApiResult<serde_json::Value> {
    // The token the request was let in with, from the header or `?token=` (as the middleware read it)
    let token = crate::bearer(&headers, &query).unwrap_or_default();
    match c.role {
        Role::Listener => {
            let h = hash(&token);
            let done = update(&s, TOKENS, |all| all.retain(|t| t.hash != h));
            if let Some(key) = &c.key {
                s.usage.revoke_listener(key);
            }
            done?;
        }
        Role::Owner if token.starts_with(OWNER_PREFIX) => {
            let ended = end_owner_session(&s, &token)?;
            return Ok(Json(serde_json::json!({"signed_out": true, "ended": ended})));
        }
        // An app signing out gives up its password
        Role::App => {
            let ended = match crate::app_passwords::of(&s, &token) {
                Some(id) => crate::app_passwords::remove(&s, &id)?,
                None => false,
            };
            return Ok(Json(serde_json::json!({"signed_out": true, "ended": ended})));
        }
        _ => return Ok(Json(serde_json::json!({"signed_out": true, "ended": false}))),
    }
    Ok(Json(serde_json::json!({"signed_out": true, "ended": true})))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ListenerZones {
    /// Zone ids listeners may play on; empty = every zone, unless `none`.
    pub zones: Vec<String>,
    /// No zone at all: listeners play in their own browser or app only.
    #[serde(default)]
    pub none: bool,
}

/// How "no zone" is stored: a list that names one zone no node has (zone ids are never empty).
/// The check needs no case of its own, and an older version reads it as the same thing.
const NO_ZONE: &str = "";

/// The zones as [`listener_zones`] read them, for `GET /v1/people/zones` and `GET /v1/me`.
fn zones_shown(stored: Option<Vec<String>>) -> ListenerZones {
    let stored = stored.unwrap_or_default();
    ListenerZones {
        none: !stored.is_empty() && stored.iter().all(|z| z == NO_ZONE),
        zones: stored.into_iter().filter(|z| z != NO_ZONE).collect(),
    }
}

/// `GET /v1/people/zones`: the zones open to listeners (`zones` empty = all, unless `none`).
pub(crate) async fn get_zones(State(s): State<Arc<NodeState>>) -> ApiResult<ListenerZones> {
    Ok(Json(zones_shown(listener_zones(&s)?)))
}

/// `PUT /v1/people/zones {zones, none?}`: these zones, every zone (`zones` empty), or no zone
/// (`none`). An empty zone id is refused, except next to `none`.
pub(crate) async fn set_zones(
    State(s): State<Arc<NodeState>>,
    Json(b): Json<ListenerZones>,
) -> ApiResult<ListenerZones> {
    let sent = b.zones.len();
    let zones: Vec<String> = b.zones.into_iter().filter(|z| !z.trim().is_empty()).collect();
    if b.none && !zones.is_empty() {
        return Err(ApiError::bad_request(
            "either the zones people may play on, or none: not both",
        ));
    }
    // An empty id names no zone. Dropping it could leave an empty list, which is every zone:
    // without `none` it is refused (with `none`, a page may send one for a node before this)
    if !b.none && zones.len() != sent {
        return Err(ApiError::bad_request(
            "a zone id is empty: send the zones' ids, or none: true for no zone",
        ));
    }
    let stored = if b.none { vec![NO_ZONE.to_string()] } else { zones };
    s.library
        .lock()
        .expect("library poisoned")
        .set_setting(ZONES, &serde_json::to_string(&stored).expect("serializes"))?;
    Ok(Json(zones_shown(Some(stored))))
}

/// Signed-in devices per person, for People.
pub fn sessions_of(s: &NodeState, key: &str) -> usize {
    load_tokens(s).iter().filter(|t| t.key == key).count()
}

pub(crate) fn sessions_of_checked(s: &NodeState, key: &str) -> Result<usize, ApiError> {
    Ok(
        load_checked(&s.library.lock().expect("library poisoned"), TOKENS)?
            .iter()
            .filter(|t| t.key == key)
            .count(),
    )
}

/// Forgets every token of `key` (People › remove).
pub fn sign_out_everywhere(s: &NodeState, key: &str) -> Result<(), ApiError> {
    let done = update(s, TOKENS, |all| all.retain(|t| t.key != key));
    s.usage.revoke_listener(key);
    done
}

/// Everything the node keeps for one listener goes (People › Remove): their own streaming
/// sign-ins and settings (`person.<key>.*`), their tokens, preferences, presence setting and
/// devices, and what was fetched with their sign-ins (TIDAL tracks, search answers, item pages).
/// Their problem reports go in People › Remove before this (people.rs).
pub async fn forget_person(s: &NodeState, key: &str) -> Result<(), ApiError> {
    let lock = crate::personal::person_lock(s, key);
    let _one = lock.lock().await;
    forget_person_locked(s, key).await
}

/// [`forget_person`] with their operation lock already held. People › Remove has already
/// revoked access and holds the separate membership lock until all of this finishes.
pub(crate) async fn forget_person_locked(s: &NodeState, key: &str) -> Result<(), ApiError> {
    let signed_out = sign_out_everywhere(s, key);
    // Their usage choice and what is still linked to them go (usage.rs), also when the token list
    // could not be written: they are already off the roster, so a retried remove never comes
    s.usage.forget_listener(key);
    // Their problem reports go in People › Remove itself, before this (people.rs)
    // Their grant and copies must not stay for when that identity is added again.
    let grant = crate::personal::forget(s, key).await;
    // Everything else goes too before a failure above is answered (removing them again finishes
    // what is left)
    // Their sign-ins still on the way: they would land again when the service answers
    let theirs = Who::Listener(key.to_string());
    crate::tidal::pending()
        .lock()
        .expect("pending")
        .retain(|_, p| p.who != theirs);
    crate::spotify::pending()
        .lock()
        .expect("pending")
        .retain(|_, p| p.who != theirs);
    crate::qobuz::clear_pending_for(&theirs);
    let settings_problems = {
        let lib = s.library.lock().expect("library poisoned");
        let mut problems = Vec::new();
        let mut keys = vec![
            crate::prefs::storage_key_of(key),
            crate::presence::visible_key(key),
        ];
        // What they read with their own sign-ins, and with the node's ([`Who::tag`])
        let on_node = Who::ListenerOnNode(key.to_string()).tag();
        for prefix in [
            format!("{PERSON_PREFIX}{key}."),
            crate::discover::contents_prefix_of(key),
            crate::discover::contents_prefix_of(&on_node),
        ] {
            match lib.settings_with_prefix(&prefix) {
                Ok(all) => keys.extend(all.into_iter().map(|(k, _)| k)),
                Err(e) => problems.push(e.to_string()),
            }
        }
        for key in keys {
            if let Err(e) = lib.delete_setting(&key) {
                problems.push(e.to_string());
            }
        }
        problems
    };
    let on_node = Who::ListenerOnNode(key.to_string()).tag();
    crate::tidal::forget_streams_of(key);
    crate::tidal::forget_streams_of(&on_node);
    crate::search::forget_answers_of(s, key);
    crate::search::forget_answers_of(s, &on_node);
    crate::devices::forget_all_of(s, key);
    // Every failure is answered, a grant still on the node first (a key to their homeserver,
    // and what removing them again is for)
    let problems: Vec<String> = [grant.err(), signed_out.err().map(|e| e.message)]
        .into_iter()
        .flatten()
        .chain(settings_problems)
        .collect();
    if !problems.is_empty() {
        return Err(ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            problems.join("; "),
        ));
    }
    Ok(())
}

/// The refusal a listener gets.
pub fn refused(why: &str) -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, format!("Not for listeners: {why}."))
}

/// What a listener may put in a queue (or announce): library songs, the services' own track ids,
/// and http(s) links to public addresses, fetched only there (each redirect, playlist entry and
/// address it resolves to is checked when the node connects: the item carries
/// [`FetchLimit::PUBLIC`], whatever the request said). Never a path or a `file:` URL, nothing on
/// the node's machine or its network: those are the owner's to play. The URI is trimmed: the one
/// checked is the one queued.
pub fn check_listener_item(it: &mut pm_zones::QueueItem) -> Result<(), ApiError> {
    it.uri = it.uri.trim().to_string();
    it.limit = Some(it.limit.map_or(FetchLimit::PUBLIC, |l| l.and(FetchLimit::PUBLIC)));
    let uri = it.uri.clone();
    let uri = uri.as_str();
    if is_service_track(uri) {
        return Ok(());
    }
    let public = FetchLimit::PUBLIC;
    let url = url::Url::parse(uri)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some());
    let Some(url) = url else {
        return Err(refused(
            "a listener queues songs from the library, the services' tracks and web links, not files or other addresses",
        ));
    };
    let literal = match url.host() {
        Some(url::Host::Ipv4(ip)) => Some(std::net::IpAddr::from(ip)),
        Some(url::Host::Ipv6(ip)) => Some(std::net::IpAddr::from(ip)),
        _ => None,
    };
    let bad_localhost = url
        .host_str()
        .is_some_and(|h| h.trim_end_matches('.').is_empty() || pm_model::net::is_localhost_domain(h));
    if literal.is_some_and(|ip| !crate::sources::allows(public, ip)) || bad_localhost {
        return Err(refused("that address is on the node's own network"));
    }
    // The URL as parsed is what is queued: `HTTP://…` or `http:\\…` would not be taken for a web
    // link when it plays (review of #177)
    it.uri = url.to_string();
    Ok(())
}

/// Where the node fetches an app password's web links: public addresses and the home network,
/// not loopback.
pub const APP_FETCH: FetchLimit = FetchLimit {
    peer: None,
    lan: true,
};

/// What an app password may queue (or announce): library songs, the services' own track ids, and
/// http(s) links, on the home network too (Home Assistant's spoken announcements come from
/// there), fetched only where [`APP_FETCH`] allows. Never a path or a `file:` URL: the node's own
/// files go in as library songs. The URI is trimmed: the one checked is the one queued.
pub fn check_app_item(it: &mut pm_zones::QueueItem) -> Result<(), ApiError> {
    it.uri = it.uri.trim().to_string();
    if is_service_track(&it.uri) {
        return Ok(());
    }
    let url = url::Url::parse(&it.uri)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::FORBIDDEN,
                "An app password queues library songs, the services' tracks and web links, not files.",
            )
        })?;
    it.limit = Some(it.limit.map_or(APP_FETCH, |l| l.and(APP_FETCH)));
    it.uri = url.to_string();
    Ok(())
}

/// What `c` may queue: anything for the owner, [`check_app_item`] for an app password,
/// [`check_listener_item`] for everyone else.
pub fn check_item(c: &Caller, it: &mut pm_zones::QueueItem) -> Result<(), ApiError> {
    match c.role {
        Role::Owner => Ok(()),
        Role::App => check_app_item(it),
        _ => check_listener_item(it),
    }
}

/// Where the node may fetch a web link `c` queues: anywhere for the owner (`None`).
pub fn fetch_limit(c: &Caller) -> Option<FetchLimit> {
    match c.role {
        Role::Owner => None,
        Role::App => Some(APP_FETCH),
        _ => Some(FetchLimit::PUBLIC),
    }
}

/// A library song or one of the services' own track ids: no address to fetch.
fn is_service_track(uri: &str) -> bool {
    use crate::*;
    const SERVICES: [&str; 13] = [
        sources::TRACK_SCHEME,
        tidal::TRACK_URI_PREFIX,
        deezer::TRACK_URI_PREFIX,
        qobuz::TRACK_URI_PREFIX,
        bandcamp::TRACK_URI_PREFIX,
        soundcloud::TRACK_URI_PREFIX,
        jamendo::TRACK_URI_PREFIX,
        opensubsonic::TRACK_URI_PREFIX,
        jellyfin::TRACK_URI_PREFIX,
        plex::TRACK_URI_PREFIX,
        audiobookshelf::TRACK_URI_PREFIX,
        youtube::VIDEO_URI_PREFIX,
        librespot::LIVE_URI,
    ];
    // (the live Spotify item is that exact link: one with more after it would be taken for a file)
    SERVICES.iter().any(|p| {
        if *p == crate::librespot::LIVE_URI {
            uri == *p
        } else {
            uri.starts_with(p)
        }
    })
}

/// A listener's JSON answers show a library file by its name, not by where the owner keeps it
/// (`file.path` of every track, in lists, albums, search and item pages alike).
pub async fn listener_response(
    resp: axum::response::Response,
    roots: &[String],
    origins: &[String],
    known: &(dyn Fn(&str) -> bool + Sync),
) -> axum::response::Response {
    use axum::http::header;
    use axum::response::IntoResponse;
    // Only application/json answers are rewritten: streams (search's NDJSON, events, audio, covers)
    // pass as they are, so a stream that ever carries file paths needs its own filtering.
    let json = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"));
    if !json {
        return resp;
    }
    let (mut parts, body) = resp.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await else {
        return ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "reading the answer failed").into_response();
    };
    let rewritten = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|mut v| {
            hide_for_listener(&mut v, roots, origins, known)
                .then(|| serde_json::to_vec(&v).ok())
                .flatten()
        });
    let body = match rewritten {
        Some(b) => {
            parts.headers.remove(header::CONTENT_LENGTH);
            axum::body::Body::from(b)
        }
        None => bytes.into(),
    };
    axum::response::Response::from_parts(parts, body)
}

/// What a listener (or party guest) sees of an answer, JSON answers and event messages alike:
/// file names, not where the owner keeps files ([`hide_file_paths`], [`hide_paths_under`]), and
/// the node's links without a sign-in ([`hide_node_tokens`]). Whether anything changed.
pub fn hide_for_listener(
    v: &mut serde_json::Value,
    roots: &[String],
    origins: &[String],
    known: &dyn Fn(&str) -> bool,
) -> bool {
    hide_file_paths(v) | hide_paths_under(v, roots) | hide_node_tokens(v, origins, known)
}

/// Every `/v1/` link in the answer loses the `token` query parameters it loses
/// (`pm_zones::node_link_without_token`: all of them on the node's own links, the node's own
/// sign-ins on a link under any other name): a queue item's cover or stream link made by a
/// browser never hands that browser's sign-in to whoever else reads the zone. Queues drop them
/// on the way in (`pm_zones::QueueItem::without_node_token`); this is the second look, on every
/// answer. Whether anything changed.
pub fn hide_node_tokens(v: &mut serde_json::Value, origins: &[String], known: &dyn Fn(&str) -> bool) -> bool {
    use serde_json::Value;
    match v {
        Value::String(t) => match pm_zones::node_link_without_token(t, origins, known) {
            Some(clean) => {
                *t = clean;
                true
            }
            None => false,
        },
        Value::Object(o) => o
            .values_mut()
            .fold(false, |c, x| hide_node_tokens(x, origins, known) | c),
        Value::Array(a) => a
            .iter_mut()
            .fold(false, |c, x| hide_node_tokens(x, origins, known) | c),
        _ => false,
    }
}

/// The sign-ins this node knows as its own, for telling a link that carries one under another
/// name (`pm_zones::node_link_tokens`): the API token, and the hashes of the owner's browser
/// and device sessions and of the listeners' tokens. Read from the library once, on first use.
pub struct KnownTokens<'a> {
    s: &'a NodeState,
}

/// Goes up whenever a sign-in store changes ([`update_in`]): a cached [`KnownSet`] from an
/// older count is read again.
static SIGN_INS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Say that the sign-ins changed (also after a restore, which replaces the stores).
pub(crate) fn sign_ins_changed() {
    SIGN_INS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}

/// A cached [`KnownSet`]: valid while no sign-in changed, the API token is the same, and it is
/// younger than two seconds (a store written some other way is read again soon).
pub struct KnownCache {
    generation: u64,
    api: Option<String>,
    at: std::time::Instant,
    set: std::sync::Arc<KnownSet>,
}

const KNOWN_FOR: std::time::Duration = std::time::Duration::from_secs(2);

/// The node's sign-ins, from the cache while it is valid, else read again: waiting for the
/// library when `wait`, else (a queue's check, which runs under the queue's lock) only when it
/// is free, and the last set read otherwise.
fn known_tokens(s: &NodeState, wait: bool) -> Option<std::sync::Arc<KnownSet>> {
    let generation = SIGN_INS.load(std::sync::atomic::Ordering::SeqCst);
    let api = s.token();
    let cached = s
        .known_tokens
        .read()
        .expect("known tokens lock")
        .as_ref()
        .map(|c| {
            (
                c.generation == generation && c.api == api && c.at.elapsed() < KNOWN_FOR,
                c.set.clone(),
            )
        });
    if let Some((true, set)) = &cached {
        return Some(set.clone());
    }
    let set = if wait {
        let lib = s.library.lock().expect("library poisoned");
        std::sync::Arc::new(KnownSet::load(&lib, api.clone()))
    } else {
        match s.library.try_lock() {
            Ok(lib) => std::sync::Arc::new(KnownSet::load(&lib, api.clone())),
            Err(_) => return cached.map(|(_, set)| set),
        }
    };
    *s.known_tokens.write().expect("known tokens lock") = Some(KnownCache {
        generation,
        api,
        at: std::time::Instant::now(),
        set: set.clone(),
    });
    Some(set)
}

#[derive(Default)]
pub struct KnownSet {
    api: Option<String>,
    hashes: std::collections::HashSet<String>,
}

impl KnownSet {
    fn load(lib: &pm_library::Library, api: Option<String>) -> Self {
        let mut hashes = std::collections::HashSet::new();
        for list in [OWNER_SESSIONS, DEVICE_SESSIONS, TOKENS] {
            if let Some(all) = lib
                .get_setting(list)
                .ok()
                .flatten()
                .and_then(|j| serde_json::from_str::<Vec<PersonToken>>(&j).ok())
            {
                hashes.extend(all.into_iter().map(|t| t.hash));
            }
        }
        hashes.extend(crate::app_passwords::passwords(lib).iter().map(|p| hash(p)));
        Self { api, hashes }
    }

    fn has(&self, t: &str) -> bool {
        self.api
            .as_deref()
            .is_some_and(|a| crate::state::same_secret(a, t))
            || self.hashes.contains(&hash(t))
    }
}

impl<'a> KnownTokens<'a> {
    pub fn lazy(s: &'a NodeState) -> Self {
        Self { s }
    }

    /// Whether `t` is one of this node's sign-ins (as they are now: an event stream open for
    /// hours sees a sign-in made after it opened).
    pub fn has(&self, t: &str) -> bool {
        known_tokens(self.s, true).is_some_and(|k| k.has(t))
    }
}

/// [`KnownTokens::has`] for a queue's own check (`pm_zones::TokenCheck`), which runs under the
/// queue's lock and never waits for the library: the cached sign-ins, read again only when the
/// library is free. A sign-in made a moment ago may be missed while the library is busy; every
/// listener answer still hides it ([`hide_node_tokens`]) and the request's own look
/// (`drop_sign_ins`) catches it on the way in.
pub fn is_node_token_if_free(s: &NodeState, t: &str) -> bool {
    known_tokens(s, false).is_some_and(|k| k.has(t))
}

/// Setting: the API token found in a saved queue's link, as `{"at": <unix s>, "hash": <the
/// token's hash>}`. Home and Settings say so while the node's token is still that one: a new
/// token (made here, or changed in the config and restarted) ends it by itself. A node's own
/// (`backup::NODE_OWN`): never carried to another node by a backup.
pub const API_TOKEN_EXPOSED: &str = "security.api_token_exposed";

/// Note that `token`, the node's API token, was exposed.
fn note_api_token_exposed(lib: &pm_library::Library, token: &str) -> Result<(), ApiError> {
    let v = serde_json::json!({"at": pm_library::db::now_unix(), "hash": hash(token)});
    Ok(lib.set_setting(API_TOKEN_EXPOSED, &v.to_string())?)
}

/// When the node's API token `token` was found in a saved queue's link; `None` once the token in
/// use is another one.
pub fn api_token_exposed_at(lib: &pm_library::Library, token: Option<&str>) -> Option<i64> {
    let v: serde_json::Value =
        serde_json::from_str(&lib.get_setting(API_TOKEN_EXPOSED).ok().flatten()?).ok()?;
    let token = token?;
    (v["hash"].as_str() == Some(hash(token).as_str()))
        .then(|| v["at"].as_i64())
        .flatten()
}

/// What cleaning the saved queues at start found: how many items carried a sign-in in one of
/// their node links, and what ended because of it.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct CleanedQueues {
    pub items: usize,
    /// The owner's browser sessions and device sign-ins ended (one of theirs, or the API token,
    /// was in a saved queue).
    pub owner_sessions_ended: bool,
    /// The node's API token itself was in a saved queue: it can only be replaced by hand.
    pub api_token_found: bool,
    /// Listeners' tokens that were in a saved queue and ended.
    pub listener_tokens_ended: usize,
    /// App passwords that were in a saved queue and were removed.
    pub app_passwords_ended: usize,
}

/// At start, before the zones restore their queues: every saved queue (`queue.*`) loses the
/// `token` query parameters of its node links, and a sign-in of this node that was in one ends,
/// since the queue was readable by everyone who could use the zone: the owner's browser sessions
/// and device sign-ins (they sign in again by themselves), a listener's token. The API token is
/// the owner's to replace (Settings): reported. A token this node doesn't know ends nothing.
///
/// What ends, and the API token's warning, is saved before any queue is cleaned: a failure on
/// the way leaves the sign-ins in the queues, so the next start finds them and does it again
/// (each step can be done twice). The node's own sign-ins found are noted first of all: once
/// they have ended they are no longer this node's own, and a link under another of the node's
/// names loses only those, so the note keeps them known until every queue has been written. A
/// token this node doesn't know isn't noted: its own links lose every token anyway, and noting it
/// would strip the same token from a link to another server at the next start.
pub fn clean_saved_queues(s: &NodeState) -> Result<CleanedQueues, ApiError> {
    let mut out = CleanedQueues::default();
    let origins = s.node_origins();
    let mut found: Vec<String> = Vec::new();
    let mut cleaned: Vec<(String, String)> = Vec::new();
    let lib = s.library.lock().expect("library poisoned");
    // A link under another of the node's names loses the node's own sign-ins too, and those
    // a start before this one found and ended but didn't finish cleaning
    let known_set = KnownSet::load(&lib, s.token());
    let pending: std::collections::BTreeSet<String> = lib
        .get_setting(QUEUE_CLEANUP_PENDING)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default();
    let known = |t: &str| known_set.has(t) || pending.contains(&hash(t));
    for (key, json) in lib.settings_with_prefix("queue.")? {
        let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&json) else {
            continue;
        };
        let Some(items) = v.get_mut("items").and_then(|i| i.as_array_mut()) else {
            continue;
        };
        let mut n = 0;
        for it in items.iter_mut() {
            let mut carried = false;
            for f in ["uri", "image"] {
                if let Some(serde_json::Value::String(link)) = it.get_mut(f) {
                    for t in pm_zones::node_link_tokens(link, &origins, &known) {
                        found.push(t.to_string());
                        carried = true;
                    }
                    if let Some(clean) = pm_zones::node_link_without_token(link, &origins, &known) {
                        *link = clean;
                    }
                }
            }
            n += usize::from(carried);
        }
        if n > 0 {
            out.items += n;
            cleaned.push((key, v.to_string()));
        }
    }
    // Before anything ends: the node's own that were found, so a start after a failure still
    // knows them (a token that isn't the node's is dropped from its own links whatever it is)
    let own: Vec<&String> = found.iter().filter(|t| known_set.has(t)).collect();
    if !own.is_empty() {
        let mut noted = pending.clone();
        noted.extend(own.iter().map(|t| hash(t)));
        lib.set_setting(
            QUEUE_CLEANUP_PENDING,
            &serde_json::to_string(&noted).expect("serializes"),
        )?;
    }
    let api = s.token();
    let owners: Vec<String> = [OWNER_SESSIONS, DEVICE_SESSIONS]
        .iter()
        .flat_map(|list| {
            lib.get_setting(list)
                .ok()
                .flatten()
                .and_then(|j| serde_json::from_str::<Vec<PersonToken>>(&j).ok())
                .unwrap_or_default()
        })
        .map(|t| t.hash)
        .collect();
    let mut listeners = Vec::new();
    for t in &found {
        let h = hash(t);
        if api.as_deref().is_some_and(|a| crate::state::same_secret(a, t)) {
            out.api_token_found = true;
        } else if owners.contains(&h) {
            out.owner_sessions_ended = true;
        } else if t.starts_with("pml_") {
            listeners.push(h);
        }
    }
    // The API token can't be replaced here: Home and Settings say so until the owner does
    if out.api_token_found {
        if let Some(t) = api.as_deref() {
            note_api_token_exposed(&lib, t)?;
        }
    }
    // The owner's sign-ins end once, as with Make a new token: one of them was readable, and
    // with the API token, every session made under it should be made again too
    if out.owner_sessions_ended || out.api_token_found {
        out.owner_sessions_ended = true;
        update_in(&lib, OWNER_SESSIONS, Vec::clear)?;
        update_in(&lib, DEVICE_SESSIONS, Vec::clear)?;
    }
    let mut listener_keys = Vec::new();
    if !listeners.is_empty() {
        listener_keys = update_in(&lib, TOKENS, |all| {
            let keys: Vec<String> = all
                .iter()
                .filter(|x| listeners.contains(&x.hash))
                .map(|x| x.key.clone())
                .collect();
            all.retain(|x| !listeners.contains(&x.hash));
            keys
        })?;
        out.listener_tokens_ended = listener_keys.len();
    }
    // An app password that was readable there goes too: the app needs a new one
    let apps: Vec<String> = found
        .iter()
        .filter(|t| t.starts_with(crate::app_passwords::PREFIX))
        .cloned()
        .collect();
    if !apps.is_empty() {
        out.app_passwords_ended = crate::app_passwords::remove_found(&lib, &apps)?;
    }
    drop(lib);
    if out.owner_sessions_ended {
        s.usage.revoke_owner();
    }
    for key in &listener_keys {
        s.usage.revoke_listener(key);
    }
    // Only now the queues lose the sign-ins: what they showed has ended; the note goes once
    // every queue is written
    let lib = s.library.lock().expect("library poisoned");
    for (key, json) in &cleaned {
        lib.set_setting(key, json)?;
    }
    if !pending.is_empty() || !found.is_empty() {
        lib.delete_setting(QUEUE_CLEANUP_PENDING)?;
    }
    Ok(out)
}

/// Replaces the folder part of every library file's path with nothing, leaving the file name:
/// in objects shaped like `pm_model::AudioFile` (`path`, `container`, `size_bytes`), in the
/// song page's "File" fact (`{label: "File", value}`, item.rs) and in queue items whose `uri` is
/// a file on the node (`/…`, `C:\\…`, `file:…`); then wherever else those paths appear in the
/// answer (a zone's error names the file it could not play). Whether anything changed.
pub fn hide_file_paths(v: &mut serde_json::Value) -> bool {
    let mut seen = Vec::new();
    let mut changed = hide_in(v, &mut seen);
    if !seen.is_empty() {
        seen.sort_by_key(|p: &String| std::cmp::Reverse(p.len()));
        seen.dedup();
        changed |= replace_paths(v, &seen);
    }
    changed
}

/// The folders the owner keeps music in (library folders and the homeserver's files), for
/// [`hide_paths_under`].
pub fn library_roots(s: &NodeState) -> Vec<String> {
    let mut roots: Vec<String> = s
        .library
        .lock()
        .expect("library poisoned")
        .list_folders()
        .unwrap_or_default()
        .into_iter()
        .map(|(p, _)| p.to_string_lossy().into_owned())
        .collect();
    if let Some(hs) = s.homeserver_files_dir() {
        roots.push(hs.to_string_lossy().into_owned());
    }
    roots.retain(|r| r.len() > 1);
    roots
}

/// Every path under one of `roots` in the answer's text, by its file name: a library song's
/// open error names its file (`cannot open /srv/music/A/x.flac: …`) where no queue item carries
/// it (review of #177). A path runs to `": "`, a quote or the end of the text.
pub fn hide_paths_under(v: &mut serde_json::Value, roots: &[String]) -> bool {
    use serde_json::Value;
    match v {
        Value::String(t) => {
            let mut changed = false;
            for root in roots {
                let root = root.trim_end_matches(['/', '\\']);
                let mut from = 0;
                while let Some(found) = t[from..].find(root) {
                    let at = from + found;
                    // A path on its own: at the start or after a space, quote, bracket, `=` or
                    // `:`, and the folder itself followed by a separator (never inside a URL)
                    let before_ok = t[..at]
                        .chars()
                        .next_back()
                        .is_none_or(|c| c.is_whitespace() || "\"'(=:".contains(c));
                    let after_ok = t[at + root.len()..].starts_with(['/', '\\']);
                    if !(before_ok && after_ok) {
                        from = at + root.len();
                        continue;
                    }
                    let rest = &t[at..];
                    let end = [": ", "\"", "\n"]
                        .iter()
                        .filter_map(|e| rest.find(e))
                        .min()
                        .unwrap_or(rest.len());
                    let name = file_name(rest[..end].trim_end_matches(['/', '\\']));
                    t.replace_range(at..at + end, &name);
                    from = at + name.len();
                    changed = true;
                }
            }
            changed
        }
        Value::Object(o) => o.values_mut().fold(false, |c, x| hide_paths_under(x, roots) | c),
        Value::Array(a) => a.iter_mut().fold(false, |c, x| hide_paths_under(x, roots) | c),
        _ => false,
    }
}

fn file_name(p: &str) -> String {
    p.rsplit(['/', '\\']).next().unwrap_or_default().to_string()
}

/// A queue item's `uri` that is a file on the node, not a link or a service's id.
fn local_path(u: &str) -> bool {
    let b = u.as_bytes();
    u.starts_with('/')
        || u.starts_with("\\\\")
        || u.starts_with("file:")
        || (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/'))
}

fn hide_in(v: &mut serde_json::Value, seen: &mut Vec<String>) -> bool {
    use serde_json::Value;
    match v {
        Value::Object(o) => {
            let mut changed = false;
            let field = if o.contains_key("container") && o.contains_key("size_bytes") {
                Some("path")
            } else if o.get("label").and_then(Value::as_str) == Some("File") {
                Some("value")
            } else if o.get("uri").and_then(Value::as_str).is_some_and(local_path) {
                Some("uri")
            } else {
                None
            };
            if let Some(Value::String(p)) = field.and_then(|f| o.get_mut(f)) {
                let name = file_name(p);
                if name != *p {
                    seen.push(std::mem::replace(p, name));
                    changed = true;
                }
            }
            for x in o.values_mut() {
                changed |= hide_in(x, seen);
            }
            changed
        }
        Value::Array(a) => a.iter_mut().fold(false, |c, x| hide_in(x, seen) | c),
        _ => false,
    }
}

/// Every hidden path, wherever else it is in the answer's text, by its file name.
fn replace_paths(v: &mut serde_json::Value, paths: &[String]) -> bool {
    use serde_json::Value;
    match v {
        Value::String(t) => {
            let mut changed = false;
            for p in paths {
                if t.contains(p.as_str()) {
                    *t = t.replace(p.as_str(), &file_name(p));
                    changed = true;
                }
            }
            changed
        }
        Value::Object(o) => o.values_mut().fold(false, |c, x| replace_paths(x, paths) | c),
        Value::Array(a) => a.iter_mut().fold(false, |c, x| replace_paths(x, paths) | c),
        _ => false,
    }
}

/// Whose sign-ins a person plays TIDAL, Qobuz and Spotify with (`GET/PUT /v1/me/sources`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MySources {
    /// The node's policy: `node`, `own` or `choice`.
    pub policy: SourcePolicy,
    /// The person's own choice (`node` or `own`), kept whatever the policy.
    #[serde(rename = "use")]
    pub choice: String,
    /// Whose sign-ins plays use now: `node` or `own`.
    pub plays_with: String,
    /// Whether the person may switch (a listener, under `choice`).
    pub may_choose: bool,
}

/// What a person may change: their own choice.
#[derive(Debug, Clone, Deserialize)]
pub struct MySourcesUpdate {
    #[serde(rename = "use")]
    pub choice: String,
}

fn my_sources_view(lib: &pm_library::Library, who: &Who) -> MySources {
    let policy = source_policy(lib);
    match who {
        Who::Listener(k) | Who::ListenerOnNode(k) => MySources {
            policy,
            choice: listener_use(lib, k).into(),
            plays_with: if plays_on_node(lib, k) { "node" } else { "own" }.into(),
            may_choose: policy == SourcePolicy::Choice,
        },
        // The owner's sign-ins are the node's
        Who::Owner => MySources {
            policy,
            choice: "node".into(),
            plays_with: "node".into(),
            may_choose: false,
        },
        // A party guest or a LAN controller plays with no one's
        Who::Nobody => MySources {
            policy,
            choice: "node".into(),
            plays_with: "none".into(),
            may_choose: false,
        },
    }
}

/// `GET /v1/me/sources`.
pub(crate) async fn my_sources(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
) -> ApiResult<MySources> {
    let lib = s.library.lock().expect("library poisoned");
    Ok(Json(my_sources_view(&lib, &Who::of(&c))))
}

/// `PUT /v1/me/sources {use: "node"|"own"}`: a listener's choice, under the `choice` policy. Their own
/// sign-ins and the node's both stay as they are; only which one plays changes.
pub(crate) async fn set_my_sources(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    Json(b): Json<MySourcesUpdate>,
) -> ApiResult<MySources> {
    let who = Who::of(&c);
    let Who::Listener(_) = &who else {
        return Err(ApiError::bad_request("the owner's sign-ins are the node's"));
    };
    if !matches!(b.choice.as_str(), "node" | "own") {
        return Err(ApiError::bad_request("use is `node` or `own`"));
    }
    let lib = s.library.lock().expect("library poisoned");
    if source_policy(&lib) != SourcePolicy::Choice {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "this node's owner decides whose sign-ins everyone plays with",
        ));
    }
    who.put(&lib, SOURCE_USE_KEY, Some(&b.choice))?;
    Ok(Json(my_sources_view(&lib, &who)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_links_in_an_answer_lose_their_token() {
        let mut v = serde_json::json!({
            "queue": [
                {"uri": "track:1", "image": "/v1/library/albums/7/cover?token=pmo_abc"},
                {"uri": "http://127.0.0.1:7788/v1/library/tracks/1/file?token=s3cret", "image": null},
                {"uri": "https://radio.example/live?token=theirs", "image": "https://cdn.example/a.jpg"}
            ],
            "now_playing": {"item": {"image": "/v1/library/albums/7/cover?a=1&token=pml_x#f"}},
            "error": "no token here"
        });
        let me = ["http://127.0.0.1:7788".to_string()];
        let no = |_: &str| false;
        assert!(hide_node_tokens(&mut v, &me, &no));
        let text = v.to_string();
        for t in ["pmo_abc", "s3cret", "pml_x"] {
            assert!(!text.contains(t), "{t}: {text}");
        }
        assert_eq!(v["queue"][0]["image"], "/v1/library/albums/7/cover");
        assert_eq!(
            v["queue"][1]["uri"],
            "http://127.0.0.1:7788/v1/library/tracks/1/file"
        );
        assert_eq!(v["queue"][2]["uri"], "https://radio.example/live?token=theirs");
        assert_eq!(
            v["now_playing"]["item"]["image"],
            "/v1/library/albums/7/cover?a=1#f"
        );
        assert!(!hide_node_tokens(&mut v, &me, &no), "nothing left to hide");
        // Another host's `/v1/` link keeps its own token
        let mut theirs = serde_json::json!(["https://other.example/v1/x?token=theirs"]);
        assert!(!hide_node_tokens(&mut theirs, &me, &no));
    }

    /// A library song's open error names its file only in its text: under the library's folders
    /// it is cut to the file name, links are left alone (review of #177).
    #[test]
    fn paths_under_the_library_folders_become_file_names() {
        let roots = vec!["/srv/music".to_string(), "C:\\Music\\".to_string()];
        let mut v = serde_json::json!({
            "error": "cannot open /srv/music/My Album/01 x.flac: no decoder",
            "reason": "C:\\Music\\A\\y.flac",
            "links": ["https://musicbrainz.org/srv/music/z", "http://nas/srv/music/a.mp3", "/srv/musical/b.flac"],
        });
        assert!(hide_paths_under(&mut v, &roots));
        assert_eq!(v["error"], "cannot open 01 x.flac: no decoder");
        assert_eq!(v["reason"], "y.flac");
        assert_eq!(
            v["links"],
            serde_json::json!([
                "https://musicbrainz.org/srv/music/z",
                "http://nas/srv/music/a.mp3",
                "/srv/musical/b.flac"
            ])
        );
    }

    #[test]
    fn listeners_see_file_names_only() {
        let mut v = serde_json::json!({"tracks": [
            {"title": "A", "file": {"path": "/srv/music/Owner/A.flac", "container": "flac", "size_bytes": 1}},
            {"title": "B", "file": {"path": "webdav://nas/share/B.mp3", "container": "mp3", "size_bytes": 2}},
            {"title": "C", "file": {"path": "C:\\Music\\C.flac", "container": "flac", "size_bytes": 3}},
            {"title": "D", "file": {"path": "D.flac", "container": "flac", "size_bytes": 4}},
        ], "folder": {"path": "/srv/music"},
           "about": [{"label": "Format", "value": "FLAC 16/44.1"}, {"label": "File", "value": "/srv/music/Owner/A.flac"}]});
        assert!(hide_file_paths(&mut v));
        let names: Vec<_> = v["tracks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["file"]["path"].clone())
            .collect();
        assert_eq!(names, ["A.flac", "B.mp3", "C.flac", "D.flac"]);
        // The song page's File fact too; other facts stay
        assert_eq!(v["about"][1]["value"], "A.flac");
        assert_eq!(v["about"][0]["value"], "FLAC 16/44.1");
        // Only library files: another object's `path` stays
        assert_eq!(v["folder"]["path"], "/srv/music");
        let mut plain = serde_json::json!({"file": {"path": "x.flac", "container": "flac", "size_bytes": 1}});
        assert!(!hide_file_paths(&mut plain));
        // A zone: queue items that are files, and its error naming one (security review
        // 2026-10-30, low)
        let mut zone = serde_json::json!({"id": "z", "error": "cannot open /srv/music/My Album/x.flac: broken",
            "queue": [{"id": 1, "uri": "/srv/music/My Album/x.flac"}, {"id": 2, "uri": "C:\\Music\\y.flac"},
                      {"id": 3, "uri": "track:4"}, {"id": 4, "uri": "https://radio.example.org/s.mp3"}]});
        assert!(hide_file_paths(&mut zone));
        assert_eq!(zone["error"], "cannot open x.flac: broken");
        let uris: Vec<_> = zone["queue"]
            .as_array()
            .unwrap()
            .iter()
            .map(|q| q["uri"].clone())
            .collect();
        assert_eq!(
            uris,
            ["x.flac", "y.flac", "track:4", "https://radio.example.org/s.mp3"]
        );
    }

    /// Sessions are kept within their cap, the oldest going first; devices have a cap of their own.
    #[test]
    fn sessions_stay_within_their_cap_oldest_first() {
        let mut all = Vec::new();
        for i in 0..OWNER_SESSIONS_CAP + 3 {
            remember(
                &mut all,
                "k",
                &format!("pmo_{i}"),
                OWNER_SESSIONS_CAP,
                &NewSignIn::default(),
            );
        }
        assert_eq!(all.len(), OWNER_SESSIONS_CAP);
        assert_eq!(all[0].hash, hash("pmo_3"), "the three oldest went");
    }

    #[tokio::test]
    async fn me_includes_owner_and_owner_name_only_for_listeners() {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-secret")).await;
        let owner_key = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let ann = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        s.set_test_owner(Some(owner_key));
        s.hs_profile_cache.lock().unwrap().insert(
            owner_key.to_string(),
            (
                std::time::Instant::now(),
                Some(pm_pubky::nexus::UserView {
                    details: pm_pubky::nexus::UserDetails {
                        name: "Gil".into(),
                        ..Default::default()
                    },
                    ..Default::default()
                }),
            ),
        );
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": ann, "access": "music", "music_enabled": true, "added_at": 0}]}).to_string(),
            )
            .unwrap();
        let ann_tok = mint(&s, ann).unwrap();
        let app = crate::router(s.clone());

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/me")
                    .header("authorization", format!("Bearer {ann_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let me_ann: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(me_ann["role"].as_str(), Some("listener"));
        assert_eq!(me_ann["owner"].as_str(), Some(owner_key));
        assert_eq!(me_ann["owner_name"].as_str(), Some("Gil"));

        let owner_resp = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/me")
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(owner_resp.status(), StatusCode::OK);
        let owner_body = axum::body::to_bytes(owner_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let me_owner: serde_json::Value = serde_json::from_slice(&owner_body).unwrap();
        assert_eq!(me_owner["role"].as_str(), Some("owner"));
        assert!(me_owner.get("owner").is_none(), "{me_owner}");
        assert!(me_owner.get("owner_name").is_none(), "{me_owner}");
    }
}
