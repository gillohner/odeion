//! What the app's update check is doing, when it checks by itself, when it asks, and what a page may
//! start: the decisions alone, so they are tested on every host. The steps are Android's
//! (`update::apk`); desktops check once at start and ask in their own dialog.
//!
//! The app checks by itself at start, and when it comes back to the screen with the last such answer
//! over [`CHECK_AGAIN`] old: Android keeps the app's process for days, so the start alone rarely
//! comes. It then asks in a dialog, but not for a version the person said *Later* to within [`LATER`].
//!
//! Settings › This device shows [`Status`] and has the button. That page can be a node's, and a node
//! can be hostile, so what it asks for is limited, and changes nothing about the app's own check and
//! question:
//! - an install needs a press the app's own window saw (`AppUpdate.takePress`), never runs while the
//!   app's dialog is open, waits longer from the second try on ([`WAITS`]) and ends after [`TRIES`]
//!   for a version (or [`DAILY_TRIES`] across versions within [`TRIES_FOR`]) per connected address,
//!   until [`TRIES_FOR`] passes, the app starts again, or the person answers the app's own dialog;
//! - a check is made [`CHECKS`] times a minute at most.
//!
//! Times are seconds of the wall clock: Android's monotonic clock stands still while the phone sleeps.

#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use serde::{Deserialize, Serialize};

/// How old the app's own last answer may be before the app, back on the screen, checks again.
pub const CHECK_AGAIN: u64 = 12 * 60 * 60;
/// How long *Later* keeps the dialog away, for that version.
pub const LATER: u64 = 24 * 60 * 60;
/// How long "the newest version" is said: an answer from this morning says nothing about now.
pub const NEWEST_FOR: u64 = 10 * 60;
/// Installs of one version a page may start.
pub const TRIES: usize = 5;
/// How long page install tries and the daily cap stay counted before starting fresh.
pub const TRIES_FOR: u64 = 24 * 60 * 60;
/// Total installs across all versions a page on one node may start within [`TRIES_FOR`].
pub const DAILY_TRIES: usize = 8;
/// How many node origins we remember try counts for at once.
const MAX_ORIGINS: usize = 16;
/// The wait after a page's first, second, … install has ended. None after the first: *Try again*
/// after one failure works at once.
pub const WAITS: [u64; TRIES - 1] = [0, 30, 2 * 60, 10 * 60];
/// Checks a page may start within a minute.
pub const CHECKS: usize = 5;

/// What the page is told (`pmdesktop:update`, `update_state`), as `{"state": "available", "version": …}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum Status {
    #[default]
    Idle,
    /// This build doesn't update itself.
    Off,
    Checking,
    Newest,
    Available {
        version: String,
    },
    /// The app asks for Android's "Install unknown apps" before it downloads.
    Allowing {
        version: String,
    },
    Downloading {
        version: String,
    },
    /// Downloaded and checked; Android's own steps (its permission, reading the file).
    Installing {
        version: String,
    },
    /// Android has the file and asks the person to confirm. The app ends when it is installed; still
    /// here means it was not, so it can be asked for again.
    Handed {
        version: String,
    },
    /// The check itself failed.
    #[serde(rename = "nocheck")]
    NoCheck,
    /// The download failed, or was not the file the feed names.
    #[serde(rename = "nodownload")]
    NoDownload {
        version: String,
    },
    /// Android didn't take it; `why` is the app's own words.
    #[serde(rename = "noinstall")]
    NoInstall {
        version: String,
        why: String,
    },
    /// Only an answer to a page, never the flow's own state: too many checks just now.
    #[serde(rename = "waitcheck")]
    WaitCheck,
    /// Only an answer to a page, never the flow's own state: too many tries for this version.
    #[serde(rename = "waitinstall")]
    WaitInstall {
        version: String,
    },
}

impl Status {
    fn version(&self) -> Option<&str> {
        match self {
            Self::Available { version }
            | Self::Allowing { version }
            | Self::Downloading { version }
            | Self::Installing { version }
            | Self::Handed { version }
            | Self::NoDownload { version }
            | Self::NoInstall { version, .. }
            | Self::WaitInstall { version } => Some(version),
            Self::Idle | Self::Off | Self::Checking | Self::Newest | Self::NoCheck | Self::WaitCheck => None,
        }
    }
}

pub(crate) const RING_HOLD_WHY: &str = "finish signing in with Pubky Ring first";

/// Which update phase to enter when no Pubky Ring sign-in is active (or once it finishes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AfterRing {
    Allowing,
    Downloading,
    Installing,
}

/// The version the person said *Later* to, and when. Kept in a file: a start is a check too.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Later {
    pub version_code: u64,
    pub at: u64,
}

/// What came of the app's own dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Install,
    Later,
    /// Nobody saw it, or nobody could answer it any more: no answer at all.
    NotShown,
}

impl Answer {
    /// `AppUpdate.ask`'s number (tools/release/android/AppUpdate.kt).
    pub fn from_code(code: i32) -> Self {
        match code {
            1 => Answer::Install,
            0 => Answer::Later,
            _ => Answer::NotShown,
        }
    }
}

/// What to do after the dialog.
#[derive(Debug, PartialEq, Eq)]
pub enum Next {
    Nothing,
    /// Keep this, so the question stays away.
    Keep(Later),
    /// The install of this version has begun.
    Install(String),
}

/// The installs a page started for one version.
#[derive(Debug, Clone, Copy)]
struct Tries {
    code: u64,
    count: usize,
    ended_at: Option<u64>,
}

const NO_TRIES: Tries = Tries {
    code: 0,
    count: 0,
    ended_at: None,
};

impl Tries {
    fn may(&self, now: u64) -> bool {
        match self.count {
            0 => true,
            TRIES.. => false,
            n => !self.ended_at.is_some_and(|at| within(now, at, WAITS[n - 1])),
        }
    }
}

/// The installs a page started on one connected address.
#[derive(Debug, Clone)]
struct NodeTries {
    origin: String,
    tries: Tries,
    daily: Vec<u64>,
}

impl NodeTries {
    fn new(origin: String) -> Self {
        NodeTries {
            origin,
            tries: NO_TRIES,
            daily: Vec::new(),
        }
    }
}

/// Whether less than `limit` went by since `at`. A clock set back in between counts as time gone by.
fn within(now: u64, at: u64, limit: u64) -> bool {
    now.checked_sub(at).is_some_and(|gone| gone < limit)
}

/// One check or download at a time: every `begin_*` refuses while one runs, and whoever began one
/// ends it with the matching result.
#[derive(Debug, Clone)]
pub struct Flow {
    status: Status,
    /// What showed before a check the app started by itself: back to it when that check fails.
    before: Status,
    /// The running check is the app's own: it asks, and the next one counts from it.
    own: bool,
    /// Somebody at the page waits for the running check: its failure shows.
    watched: bool,
    /// The dialog is open.
    asking: bool,
    /// The app's own prompt is waiting for a Pubky Ring sign-in to finish.
    ask_paused: bool,
    /// An install is waiting for a Pubky Ring sign-in to finish before Android's prompt.
    ring_hold: bool,
    answered_at: Option<u64>,
    own_at: Option<u64>,
    later: Option<Later>,
    /// The versionCode the feed had last.
    code: u64,
    page_checks: Vec<u64>,
    /// The running install is a page's.
    by_page: bool,
    /// The connected address that started the running page install.
    active_origin: Option<String>,
    /// Per-address page install tries.
    node_tries: Vec<NodeTries>,
}

impl Flow {
    pub const fn new() -> Self {
        Flow {
            status: Status::Idle,
            before: Status::Idle,
            own: false,
            watched: false,
            asking: false,
            ask_paused: false,
            ring_hold: false,
            answered_at: None,
            own_at: None,
            later: None,
            code: 0,
            page_checks: Vec::new(),
            by_page: false,
            active_origin: None,
            node_tries: Vec::new(),
        }
    }

    fn slot_mut(&mut self, origin: &str) -> &mut NodeTries {
        if let Some(pos) = self.node_tries.iter().position(|n| n.origin == origin) {
            let entry = self.node_tries.remove(pos);
            self.node_tries.push(entry);
        } else {
            if self.node_tries.len() >= MAX_ORIGINS {
                self.node_tries.remove(0);
            }
            self.node_tries.push(NodeTries::new(origin.to_string()));
        }
        self.node_tries.last_mut().expect("pushed entry")
    }

    pub fn status(&self, now: u64) -> Status {
        match (&self.status, self.answered_at) {
            (Status::Newest, Some(at)) if !within(now, at, NEWEST_FOR) => Status::Idle,
            (s, _) => s.clone(),
        }
    }

    /// This build doesn't update itself: nothing begins any more.
    pub fn off(&mut self) {
        self.status = Status::Off;
    }

    fn free(&self) -> bool {
        !self.ring_hold
            && !matches!(
                self.status,
                Status::Off
                    | Status::Checking
                    | Status::Allowing { .. }
                    | Status::Downloading { .. }
                    | Status::Installing { .. }
            )
    }

    /// The app started, or is on the screen again: whether to check now. A page's check that runs
    /// just then becomes the app's own too, so a page can't keep the question away by checking first.
    pub fn begin_by_itself(&mut self, now: u64) -> bool {
        if self.asking
            || self.ask_paused
            || self.ring_hold
            || self.own_at.is_some_and(|at| within(now, at, CHECK_AGAIN))
        {
            return false;
        }
        if self.status == Status::Checking {
            self.own = true;
            return false;
        }
        if !self.free() {
            return false;
        }
        self.before = std::mem::replace(&mut self.status, Status::Checking);
        self.own = true;
        true
    }

    /// The page's button: whether to check now, or what to tell the page instead. During the app's
    /// own check that one's failure shows too, but it stays the app's own.
    pub fn page_check(&mut self, now: u64) -> Result<bool, Status> {
        if self.status == Status::Checking {
            self.watched = true;
            return Ok(false);
        }
        if self.asking || !self.free() {
            return Err(self.status(now));
        }
        self.page_checks.retain(|at| within(now, *at, 60));
        if self.page_checks.len() >= CHECKS {
            return Err(Status::WaitCheck);
        }
        self.page_checks.push(now);
        self.status = Status::Checking;
        self.watched = true;
        Ok(true)
    }

    /// The feed was read: the newer version it has (versionCode and name), if any. Whether to ask
    /// about it in the dialog now; then [`Flow::answered`] ends that.
    pub fn checked(&mut self, now: u64, newer: Option<(u64, &str)>) -> bool {
        let own = std::mem::take(&mut self.own);
        self.ask_paused = false;
        self.watched = false;
        self.answered_at = Some(now);
        if own {
            self.own_at = Some(now);
        }
        let Some((code, version)) = newer else {
            self.status = Status::Newest;
            return false;
        };
        self.code = code;
        self.status = Status::Available {
            version: version.into(),
        };
        let later = self
            .later
            .is_some_and(|l| l.version_code == code && within(now, l.at, LATER));
        self.asking = own && !later;
        self.asking
    }

    /// The feed could not be read.
    pub fn check_failed(&mut self) {
        self.own = false;
        self.status = if std::mem::take(&mut self.watched) {
            Status::NoCheck
        } else {
            std::mem::take(&mut self.before)
        };
    }

    /// The dialog is gone. An answer also gives the page its tries back. One that was not shown
    /// is still to be asked: the next return to the screen checks again.
    pub fn answered(&mut self, now: u64, version_code: u64, answer: Answer) -> Next {
        self.asking = false;
        match answer {
            Answer::NotShown => {
                self.own_at = None;
                Next::Nothing
            }
            Answer::Later => {
                self.node_tries.clear();
                self.active_origin = None;
                let later = Later {
                    version_code,
                    at: now,
                };
                self.later = Some(later);
                Next::Keep(later)
            }
            Answer::Install => {
                self.node_tries.clear();
                self.active_origin = None;
                let Status::Available { version } = &self.status else {
                    return Next::Nothing;
                };
                let version = version.clone();
                self.downloading(version_code, &version);
                Next::Install(version)
            }
        }
    }

    /// The *Later* from an earlier start.
    pub fn remember(&mut self, later: Option<Later>) {
        self.later = later;
    }

    /// The page asks to install: only a version the app itself found, one at a time, after a press
    /// (`pressed`: the app's own window saw it), and within the tries. The version that begins, or
    /// what to tell the page instead.
    pub fn page_install(&mut self, now: u64, pressed: bool) -> Result<String, Status> {
        self.page_install_for(now, pressed, None)
    }

    /// Same as [`Flow::page_install`], scoped to the connected page `origin` so tries exhausted on
    /// one node do not block another.
    pub fn page_install_for(
        &mut self,
        now: u64,
        pressed: bool,
        origin: Option<&str>,
    ) -> Result<String, Status> {
        if self.ring_hold {
            if let Some(version) = self.status.version() {
                return Err(Status::NoInstall {
                    version: version.to_string(),
                    why: RING_HOLD_WHY.into(),
                });
            }
            return Err(self.status(now));
        }
        let version = match &self.status {
            Status::Available { version }
            | Status::Handed { version }
            | Status::NoDownload { version }
            | Status::NoInstall { version, .. }
                if !self.asking =>
            {
                version.clone()
            }
            _ => return Err(self.status(now)),
        };
        if !pressed {
            return Err(Status::NoInstall {
                version,
                why: "the app saw no press on the button; wait for the app\u{2019}s own update dialog".into(),
            });
        }
        let key = origin.unwrap_or("").to_string();
        let code = self.code;
        let slot = self.slot_mut(&key);
        if code > slot.tries.code || slot.tries.ended_at.is_some_and(|at| !within(now, at, TRIES_FOR)) {
            slot.tries = Tries { code, ..NO_TRIES };
        }
        slot.daily.retain(|at| within(now, *at, TRIES_FOR));
        if !slot.tries.may(now) || slot.daily.len() >= DAILY_TRIES {
            return Err(Status::WaitInstall { version });
        }
        slot.tries.count += 1;
        slot.daily.push(now);
        self.ask_paused = false;
        self.active_origin = Some(key);
        self.by_page = true;
        self.downloading(code, &version);
        Ok(version)
    }

    pub fn allowing(&mut self, version: &str) {
        self.status = Status::Allowing {
            version: version.into(),
        };
    }

    /// Allowed: on to the download.
    pub fn allowed(&mut self, version: &str) {
        self.downloading(self.code, version);
    }

    /// The version it downloads now: a newer one can have come since it was found.
    pub fn downloading(&mut self, code: u64, version: &str) {
        self.code = code;
        if self.by_page {
            if let Some(orig) = self.active_origin.clone() {
                let slot = self.slot_mut(&orig);
                slot.tries.code = slot.tries.code.max(code);
            }
        }
        self.status = Status::Downloading {
            version: version.into(),
        };
    }

    pub fn installing(&mut self, version: &str) {
        self.status = Status::Installing {
            version: version.into(),
        };
    }

    /// Pause the app's own update prompt while a Pubky Ring sign-in is active so Settings stays
    /// usable, while keeping `own_at` so `back()` does not start a duplicate check during sign-in.
    pub fn pause_ask(&mut self) {
        self.asking = false;
        self.ask_paused = true;
    }

    /// Clear a paused prompt that could not be shown (timed out while Ring remained active) so the
    /// next return to the screen checks again.
    pub fn cancel_paused_ask(&mut self) {
        if self.ask_paused {
            self.ask_paused = false;
            self.own_at = None;
        }
    }

    /// Re-arm the app's own update prompt after a Pubky Ring sign-in finishes, if still idle on the
    /// same available version and not superseded meanwhile.
    pub fn resume_ask(&mut self, now: u64, version_code: u64) -> bool {
        let paused = std::mem::take(&mut self.ask_paused);
        if !paused
            || self.asking
            || self.ring_hold
            || self.code != version_code
            || !matches!(self.status, Status::Available { .. })
        {
            return false;
        }
        let later = self
            .later
            .is_some_and(|l| l.version_code == version_code && within(now, l.at, LATER));
        if later {
            return false;
        }
        self.own_at = Some(now);
        self.asking = true;
        true
    }

    /// Hold an install in `Available` while a Pubky Ring sign-in is active without dropping
    /// `by_page` or allowing concurrent installs/checks.
    pub fn begin_ring_hold(&mut self, version: &str) {
        self.ask_paused = false;
        self.ring_hold = true;
        self.status = Status::Available {
            version: version.into(),
        };
    }

    fn apply_after_ring(&mut self, after: AfterRing, version: &str) {
        match after {
            AfterRing::Allowing => self.allowing(version),
            AfterRing::Downloading => self.allowed(version),
            AfterRing::Installing => self.installing(version),
        }
    }

    /// Enter `Allowing`, `Downloading`, or `Installing` immediately when no Pubky Ring sign-in is active.
    pub fn enter_install_prompt(&mut self, after: AfterRing, version: &str) -> bool {
        if self.asking || self.ring_hold {
            return false;
        }
        self.apply_after_ring(after, version);
        true
    }

    /// Resume into `Allowing`, `Downloading`, or `Installing` once a Pubky Ring sign-in finishes.
    pub fn finish_ring_hold(&mut self, after: AfterRing, version: &str) -> bool {
        if !std::mem::take(&mut self.ring_hold)
            || self.asking
            || !matches!(self.status, Status::Available { .. })
        {
            return false;
        }
        self.apply_after_ring(after, version);
        true
    }

    /// End a held install when the Ring wait timed out while sign-in remained active.
    pub fn timeout_ring_hold(&mut self, now: u64, version: &str) {
        self.ring_hold = false;
        self.handed(now, version, Some(RING_HOLD_WHY.into()));
    }

    fn install_ended(&mut self, now: u64) {
        if std::mem::take(&mut self.by_page) {
            if let Some(orig) = self.active_origin.take() {
                self.slot_mut(&orig).tries.ended_at = Some(now);
            }
        }
    }

    pub fn download_failed(&mut self, now: u64) {
        self.install_ended(now);
        if let Status::Downloading { version } = &self.status {
            self.status = Status::NoDownload {
                version: version.clone(),
            };
        }
    }

    /// The feed, read once more for an install, had nothing newer any more.
    pub fn nothing_newer(&mut self, now: u64) {
        self.install_ended(now);
        self.answered_at = Some(now);
        self.status = Status::Newest;
    }

    /// Android's installer answered: `None` when it has the file, else why not.
    pub fn handed(&mut self, now: u64, version: &str, why_not: Option<String>) {
        self.install_ended(now);
        let version = version.into();
        self.status = match why_not {
            None => Status::Handed { version },
            Some(why) => Status::NoInstall { version, why },
        };
    }
}

/// The page's script that says how the update is going.
pub fn event_script(st: &Status) -> String {
    format!(
        "window.dispatchEvent(new CustomEvent('pmdesktop:update',{{detail:{}}}));",
        serde_json::to_string(st).unwrap_or_else(|_| "null".into())
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: u64 = 1_800_000_000;
    const HOUR: u64 = 60 * 60;
    const V: &str = "0.3.0-11";

    fn available(v: &str) -> Status {
        Status::Available { version: v.into() }
    }

    /// The app's own check found version 11, and the person said Later.
    fn found() -> Flow {
        let mut f = Flow::new();
        assert!(f.begin_by_itself(T));
        assert!(f.checked(T, Some((11, V))));
        assert!(matches!(f.answered(T, 11, Answer::Later), Next::Keep(_)));
        f
    }

    /// Android keeps the process: coming back to the screen checks again, once the last answer is
    /// 12 hours old. Before, only a start did.
    #[test]
    fn back_on_the_screen_it_checks_again_after_12_hours() {
        let mut f = Flow::new();
        assert!(f.begin_by_itself(T), "at start");
        assert!(!f.begin_by_itself(T), "one at a time");
        assert!(!f.checked(T, None));
        assert!(!f.begin_by_itself(T + 60));
        assert!(!f.begin_by_itself(T + 12 * HOUR - 1));
        assert!(f.begin_by_itself(T + 12 * HOUR));
        // A check that failed is no answer: the next return tries again
        f.check_failed();
        assert!(f.begin_by_itself(T + 12 * HOUR + 5));
        f.checked(T + 12 * HOUR + 5, None);
        assert!(!f.begin_by_itself(T + 13 * HOUR));
        // The phone's clock was wrong and is set back: no waiting for the old time to come again
        assert!(f.begin_by_itself(T - 1000 * HOUR));
    }

    #[test]
    fn later_keeps_the_question_away_for_that_version_for_24_hours() {
        let mut f = Flow::new();
        assert!(f.begin_by_itself(T));
        assert!(f.checked(T, Some((11, V))), "asks");
        let Next::Keep(kept) = f.answered(T, 11, Answer::Later) else {
            panic!("Later is kept");
        };
        assert_eq!(
            kept,
            Later {
                version_code: 11,
                at: T
            }
        );
        assert!(f.begin_by_itself(T + 13 * HOUR));
        assert!(!f.checked(T + 13 * HOUR, Some((11, V))), "the same version");
        assert_eq!(f.status(T + 13 * HOUR), available(V), "Settings still offers it");

        // A new start within the day remembers it (update.json); a newer version is asked about
        let json = serde_json::to_string(&kept).unwrap();
        for (at, code, asks) in [
            (T + 23 * HOUR, 11, false),
            (T + 24 * HOUR, 11, true),
            (T + HOUR, 12, true),
            (T - HOUR, 11, true), // (the clock was set back)
        ] {
            let mut f = Flow::new();
            f.remember(serde_json::from_str(&json).unwrap());
            assert!(f.begin_by_itself(at));
            assert_eq!(f.checked(at, Some((code, "x"))), asks, "{at} {code}");
        }
    }

    #[test]
    fn install_in_the_dialog_begins_at_once() {
        let mut f = Flow::new();
        f.begin_by_itself(T);
        assert!(f.checked(T, Some((11, V))));
        assert!(
            !f.begin_by_itself(T + 13 * HOUR),
            "no second dialog over an open one"
        );
        assert_eq!(f.answered(T, 11, Answer::Install), Next::Install(V.into()));
        assert_eq!(f.status(T), Status::Downloading { version: V.into() });
    }

    /// A dialog that could not be shown is no Later: nothing is kept, and the next return to the
    /// screen asks.
    #[test]
    fn a_question_nobody_saw_is_no_later() {
        assert_eq!(Answer::from_code(1), Answer::Install);
        assert_eq!(Answer::from_code(0), Answer::Later);
        assert_eq!(Answer::from_code(-1), Answer::NotShown);
        let mut f = Flow::new();
        f.begin_by_itself(T);
        assert!(f.checked(T, Some((11, V))));
        assert_eq!(f.answered(T, 11, Answer::NotShown), Next::Nothing);
        assert_eq!(f.status(T), available(V), "Settings offers it meanwhile");
        assert!(f.begin_by_itself(T + 5));
        assert!(f.checked(T + 5, Some((11, V))), "asked again");
    }

    /// The button works whatever *Later* or the 12 hours say, and a check of its own opens no dialog.
    #[test]
    fn the_button_checks_whenever_and_opens_no_dialog() {
        let mut f = found();
        assert_eq!(f.page_check(T), Ok(true));
        assert_eq!(f.status(T), Status::Checking);
        assert_eq!(f.page_check(T), Ok(false), "one at a time");
        assert!(!f.checked(T + 5, Some((12, "0.3.0-12"))));
        assert_eq!(f.status(T + 5), available("0.3.0-12"));
    }

    /// Only a press shows a failure; a check nobody asked for leaves what was there.
    #[test]
    fn a_failed_check_shows_only_when_it_was_asked_for() {
        let mut f = Flow::new();
        f.begin_by_itself(T);
        f.check_failed();
        assert_eq!(f.status(T), Status::Idle);
        assert_eq!(f.page_check(T), Ok(true));
        f.check_failed();
        assert_eq!(f.status(T), Status::NoCheck);
        // Pressed while the app's own check runs: that check answers the press
        f.begin_by_itself(T);
        assert_eq!(f.page_check(T), Ok(false));
        f.check_failed();
        assert_eq!(f.status(T), Status::NoCheck);
    }

    /// A page that checks at the moment the app does, before it, or all the time: the app's own
    /// question comes all the same, and its 12 hours count from its own checks.
    #[test]
    fn a_pages_check_never_keeps_the_apps_question_away() {
        // During the app's own check
        let mut f = Flow::new();
        assert!(f.begin_by_itself(T));
        assert_eq!(f.page_check(T), Ok(false));
        assert!(f.checked(T, Some((11, V))), "still asked");
        // Just before it (the page hears `pmdesktop:resumed` first)
        let mut f = Flow::new();
        assert_eq!(f.page_check(T), Ok(true));
        assert!(!f.begin_by_itself(T), "one at a time");
        assert!(f.checked(T, Some((11, V))), "still asked");
        // All day long
        let mut f = Flow::new();
        f.begin_by_itself(T);
        f.checked(T, None);
        for h in 1..12 {
            assert_eq!(f.page_check(T + h * HOUR), Ok(true));
            f.checked(T + h * HOUR, Some((11, V)));
        }
        assert!(f.begin_by_itself(T + 12 * HOUR), "12 hours after its own check");
        assert!(f.checked(T + 12 * HOUR, Some((11, V))));
        // While the dialog is open nothing of the page's gets under it
        assert_eq!(f.page_check(T + 12 * HOUR), Err(available(V)));
        assert_eq!(f.page_install(T + 12 * HOUR, true), Err(available(V)));
        assert_eq!(
            f.answered(T + 12 * HOUR, 11, Answer::Install),
            Next::Install(V.into())
        );
    }

    #[test]
    fn a_page_checks_a_few_times_a_minute_at_most() {
        let mut f = Flow::new();
        let mut run = 0;
        for s in 0..60 {
            match f.page_check(T + s) {
                Ok(true) => {
                    run += 1;
                    f.checked(T + s, None);
                }
                other => assert_eq!(other, Err(Status::WaitCheck)),
            }
        }
        assert_eq!(run, CHECKS);
        assert_eq!(f.status(T + 59), Status::Newest, "the last answer stays");
        assert!(f.begin_by_itself(T + 59), "the app's own check is not counted");
        f.checked(T + 59, None);
        assert_eq!(f.page_check(T + 60), Ok(true), "a minute later it works again");
    }

    #[test]
    fn the_newest_version_is_said_only_while_it_is_news() {
        let mut f = Flow::new();
        f.page_check(T).unwrap();
        f.checked(T, None);
        assert_eq!(f.status(T + 60), Status::Newest);
        assert_eq!(f.status(T + NEWEST_FOR), Status::Idle);
    }

    /// The page may only say "install": nothing begins unless the app found a version itself.
    #[test]
    fn install_needs_a_version_the_app_found_and_runs_once() {
        let mut f = Flow::new();
        assert_eq!(f.page_install(T, true), Err(Status::Idle));
        f.page_check(T).unwrap();
        assert_eq!(f.page_install(T, true), Err(Status::Checking));
        f.checked(T, None);
        assert_eq!(f.page_install(T, true), Err(Status::Newest));
        f.page_check(T).unwrap();
        f.checked(T, Some((11, V)));
        assert_eq!(f.page_install(T, true).as_deref(), Ok(V));
        let busy = Status::Downloading { version: V.into() };
        assert_eq!(f.page_install(T, true), Err(busy.clone()), "one at a time");
        assert_eq!(f.page_check(T), Err(busy));
        assert!(!f.begin_by_itself(T + 13 * HOUR));
        f.allowing(V);
        assert!(f.page_install(T, true).is_err() && f.page_check(T).is_err());
        // Allowed, and then the feed can't be read: it has an end
        f.allowed(V);
        f.download_failed(T);
        assert_eq!(f.status(T), Status::NoDownload { version: V.into() });
        assert_eq!(f.page_install(T, true).as_deref(), Ok(V), "Try again, at once");
        f.installing(V);
        assert!(f.page_install(T, true).is_err() && f.page_check(T).is_err());
    }

    /// Without a press the app's own window saw, nothing begins and no try is used up.
    #[test]
    fn a_page_cannot_install_without_a_press() {
        let mut f = found();
        for s in 0..100 {
            let r = f.page_install(T + s, false);
            assert!(matches!(r, Err(Status::NoInstall { .. })), "{r:?}");
            assert_eq!(f.status(T + s), available(V));
        }
        assert_eq!(f.page_install(T + 100, true).as_deref(), Ok(V));
    }

    /// One failure: Try again works at once. Then it takes longer each time, and ends.
    #[test]
    fn each_try_of_a_page_waits_longer_and_they_end() {
        let mut f = found();
        let mut at = T;
        let wait = || Err(Status::WaitInstall { version: V.into() });
        for (n, after) in [0, 30, 120, 600].into_iter().enumerate() {
            assert_eq!(f.page_install(at, true).as_deref(), Ok(V), "try {}", n + 1);
            at += 40; // (the wait counts from its end, not its start)
            match n {
                0 => f.download_failed(at),
                1 => f.handed(at, V, None),
                _ => f.handed(at, V, Some("not allowed".into())),
            }
            if after > 0 {
                assert_eq!(f.page_install(at, true), wait(), "at once after try {}", n + 1);
                assert_eq!(f.page_install(at + after - 1, true), wait());
            }
            at += after;
        }
        assert_eq!(f.page_install(at, true).as_deref(), Ok(V), "the last try");
        f.handed(at, V, None);
        assert_eq!(
            f.page_install(at + 24 * HOUR - 1, true),
            wait(),
            "still locked within 24h"
        );
        assert_eq!(
            f.status(at),
            Status::Handed { version: V.into() },
            "what shows stays"
        );
        // A check, which finds the same version, gives none back
        f.page_check(at).unwrap();
        f.checked(at, Some((11, V)));
        assert_eq!(f.page_install(at, true), wait());
        assert_eq!(
            f.page_install(at + 24 * HOUR - 1, true),
            wait(),
            "still locked within 24h"
        );
        // After 24 hours, the tries come back
        assert_eq!(
            f.page_install(at + 24 * HOUR, true).as_deref(),
            Ok(V),
            "tries return after 24h"
        );
        // The person's answer in the app's own dialog does, and so does a newer version
        let mut newer = f.clone();
        newer.checked(at, Some((12, "0.3.0-12")));
        assert_eq!(newer.page_install(at, true).as_deref(), Ok("0.3.0-12"));
    }

    #[test]
    fn daily_cap_limits_tries_across_versions_and_per_node_resets_when_address_changes() {
        let mut f = found();
        let mut at = T;
        let node_a = Some("http://192.168.1.10:7788");
        let node_b = Some("http://192.168.1.20:7788");
        for v_code in [11u64, 12] {
            let ver = format!("0.3.0-{v_code}");
            f.checked(at, Some((v_code, &ver)));
            while f.page_install_for(at, true, node_a).is_ok() {
                at += 1;
                f.handed(at, &ver, None);
                at += 600;
            }
        }
        f.checked(at, Some((13, "0.3.0-13")));
        assert_eq!(
            f.page_install_for(at, true, node_a),
            Err(Status::WaitInstall {
                version: "0.3.0-13".into()
            }),
            "daily cap across versions blocks v13 on node A"
        );
        assert_eq!(
            f.page_install_for(at, true, node_b).as_deref(),
            Ok("0.3.0-13"),
            "changing node starts tries again"
        );
        f.handed(at, "0.3.0-13", None);
        assert_eq!(
            f.page_install_for(at + 1, true, node_a),
            Err(Status::WaitInstall {
                version: "0.3.0-13".into()
            })
        );
        assert_eq!(
            f.page_install_for(T + 24 * HOUR + 1, true, node_a).as_deref(),
            Ok("0.3.0-13"),
            "daily cap resets after 24h"
        );
    }

    #[test]
    fn partial_tries_reset_after_24_hours() {
        let mut f = found();
        let mut at = T;
        // Use 4 (< TRIES = 5) failed tries on day 1.
        for _ in 0..4 {
            f.page_install(at, true).unwrap();
            at += 1;
            f.handed(at, V, None);
            at += 600;
        }
        // More than 24h later, all 5 tries should be available again (not locked on 1 more failure).
        let next_day = at + 24 * HOUR;
        for n in 0..TRIES {
            let t = next_day + (n as u64) * 700;
            assert_eq!(f.page_install(t, true).as_deref(), Ok(V), "day-2 try {}", n + 1);
            f.handed(t + 1, V, None);
        }
        assert_eq!(
            f.page_install(next_day + 10_000, true),
            Err(Status::WaitInstall { version: V.into() })
        );
    }

    #[test]
    fn no_press_message_names_the_apps_own_dialog() {
        let mut f = found();
        let err = f.page_install(T, false).unwrap_err();
        let Status::NoInstall { why, .. } = err else {
            panic!("expected NoInstall, got {err:?}");
        };
        assert!(
            why.contains("update dialog") || why.contains("app\u{2019}s own"),
            "expected dialog hint in {why:?}"
        );
    }

    #[test]
    fn an_answer_in_the_apps_dialog_gives_the_tries_back() {
        let mut f = found();
        for _ in 0..2 {
            f.page_install(T, true).unwrap();
            f.handed(T, V, None);
        }
        assert!(f.page_install(T, true).is_err());
        let day = T + 25 * HOUR;
        assert!(f.begin_by_itself(day));
        assert!(f.checked(day, Some((11, V))));
        f.answered(day, 11, Answer::NotShown);
        f.node_tries[0].tries.ended_at = Some(day);
        assert!(f.page_install(day, true).is_err(), "not shown is no answer");
        assert!(f.begin_by_itself(day));
        assert!(f.checked(day, Some((11, V))));
        f.answered(day, 11, Answer::Later);
        assert_eq!(f.page_install(day, true).as_deref(), Ok(V));
    }

    #[test]
    fn hitting_try_or_daily_cap_while_ring_is_active_keeps_paused_prompt() {
        let mut f = found();
        let mut at = T;
        for _ in 0..4 {
            assert_eq!(f.page_install(at, true).as_deref(), Ok(V));
            f.handed(at + 1, V, None);
            at += 700;
        }
        assert_eq!(f.page_check(at), Ok(true));
        assert!(!f.checked(at, Some((12, "0.3.0-12"))));
        for _ in 0..4 {
            assert_eq!(f.page_install(at, true).as_deref(), Ok("0.3.0-12"));
            f.handed(at + 1, "0.3.0-12", None);
            at += 700;
        }
        let check_at = T + 13 * HOUR;
        assert!(f.begin_by_itself(check_at));
        assert!(f.checked(check_at, Some((13, "0.3.0-13"))));
        f.pause_ask();
        assert_eq!(
            f.page_install(check_at + 1, true),
            Err(Status::WaitInstall {
                version: "0.3.0-13".into()
            })
        );
        assert!(
            f.resume_ask(check_at + 2, 13),
            "paused app update prompt stays armed after WaitInstall"
        );
    }

    #[test]
    fn page_install_for_during_ring_hold_returns_no_install_with_ring_message() {
        let mut f = found();
        assert_eq!(
            f.page_install_for(T + 1, true, Some("https://a.example"))
                .as_deref(),
            Ok(V)
        );
        f.begin_ring_hold(V);
        assert_eq!(
            f.page_install_for(T + 2, true, Some("https://a.example")),
            Err(Status::NoInstall {
                version: V.into(),
                why: "finish signing in with Pubky Ring first".into(),
            })
        );
        assert_eq!(f.status(T + 2), Status::Available { version: V.into() });
        assert!(f.finish_ring_hold(AfterRing::Downloading, V));
        f.handed(T + 3, V, None);
        // Repeat taps while held must not consume extra tries or block the retry right after.
        assert_eq!(
            f.page_install_for(T + 4, true, Some("https://a.example"))
                .as_deref(),
            Ok(V)
        );
    }

    /// The review's hostile page: it asks for a check and an install every second for a day, whatever
    /// the last one came to, even with every press it could wish for.
    #[test]
    fn a_hostile_page_gets_a_handful_of_installs_and_no_more() {
        let mut f = found();
        let mut begun = Vec::new();
        for s in 0..24 * HOUR {
            let now = T + s;
            if f.page_check(now) == Ok(true) {
                f.checked(now, Some((11, V)));
            }
            if f.page_install(now, true).is_ok() {
                match begun.len() % 4 {
                    0 => f.handed(now, V, None),
                    1 => f.download_failed(now),
                    2 => f.handed(now, V, Some("not allowed".into())),
                    _ => f.nothing_newer(now),
                }
                begun.push(s);
            }
        }
        assert_eq!(begun.len(), TRIES, "{begun:?}");
        assert!(begun[4] - begun[0] >= 30 + 120 + 600, "{begun:?}");
        // One that waits for no press gets none at all
        let mut f = found();
        assert!((0..HOUR).all(|s| f.page_install(T + s, false).is_err()));
    }

    #[test]
    fn a_build_without_updates_never_begins() {
        let mut f = Flow::new();
        f.off();
        assert!(!f.begin_by_itself(T));
        assert_eq!(f.page_check(T), Err(Status::Off));
        assert_eq!(f.page_install(T, true), Err(Status::Off));
        assert_eq!(f.status(T), Status::Off);
    }

    /// The words the page reads (`appUpdateWords`, crates/pm-web/ui/app/06-engines.js).
    #[test]
    fn the_page_is_told_in_these_words() {
        let v = || V.to_string();
        for (st, json) in [
            (Status::Idle, r#"{"state":"idle"}"#),
            (Status::Off, r#"{"state":"off"}"#),
            (Status::Checking, r#"{"state":"checking"}"#),
            (Status::Newest, r#"{"state":"newest"}"#),
            (
                Status::Available { version: v() },
                r#"{"state":"available","version":"0.3.0-11"}"#,
            ),
            (
                Status::Allowing { version: v() },
                r#"{"state":"allowing","version":"0.3.0-11"}"#,
            ),
            (
                Status::Downloading { version: v() },
                r#"{"state":"downloading","version":"0.3.0-11"}"#,
            ),
            (
                Status::Installing { version: v() },
                r#"{"state":"installing","version":"0.3.0-11"}"#,
            ),
            (
                Status::Handed { version: v() },
                r#"{"state":"handed","version":"0.3.0-11"}"#,
            ),
            (Status::NoCheck, r#"{"state":"nocheck"}"#),
            (
                Status::NoDownload { version: v() },
                r#"{"state":"nodownload","version":"0.3.0-11"}"#,
            ),
            (
                Status::NoInstall {
                    version: v(),
                    why: "x".into(),
                },
                r#"{"state":"noinstall","version":"0.3.0-11","why":"x"}"#,
            ),
            (Status::WaitCheck, r#"{"state":"waitcheck"}"#),
            (
                Status::WaitInstall { version: v() },
                r#"{"state":"waitinstall","version":"0.3.0-11"}"#,
            ),
        ] {
            assert_eq!(serde_json::to_string(&st).unwrap(), json);
        }
        assert_eq!(
            event_script(&available("a\"b")),
            r#"window.dispatchEvent(new CustomEvent('pmdesktop:update',{detail:{"state":"available","version":"a\"b"}}));"#
        );
    }
}
