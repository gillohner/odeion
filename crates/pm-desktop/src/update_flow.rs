//! What the app's update check is doing, when it checks by itself, and when it asks: the decisions
//! alone, so they are tested on every host. The steps are Android's (`update::apk`); desktops check
//! once at start and ask in their own dialog.
//!
//! The app checks by itself at start, and when it comes back to the screen with the last answer over
//! [`CHECK_AGAIN`] old: Android keeps the app's process for days, so the start alone rarely comes. It
//! then asks in a dialog, but not for a version the person said *Later* to within [`LATER`].
//! Settings › This device shows [`Status`] and has the button; a press there always checks, and its
//! answer shows in Settings instead of a dialog.
//!
//! Times are seconds of the wall clock: Android's monotonic clock stands still while the phone sleeps.

#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use serde::{Deserialize, Serialize};

/// How old the last answer may be before the app, back on the screen, checks again.
pub const CHECK_AGAIN: u64 = 12 * 60 * 60;
/// How long *Later* keeps the dialog away, for that version.
pub const LATER: u64 = 24 * 60 * 60;
/// How long "the newest version" is said: an answer from this morning says nothing about now.
pub const NEWEST_FOR: u64 = 10 * 60;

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
}

/// The version the person said *Later* to, and when. Kept in a file: a start is a check too.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Later {
    pub version_code: u64,
    pub at: u64,
}

/// Whether less than `limit` went by since `at`. A clock set back in between counts as time gone by.
fn within(now: u64, at: u64, limit: u64) -> bool {
    now.checked_sub(at).is_some_and(|gone| gone < limit)
}

/// One check or download at a time: every `begin_*` refuses while one runs, and whoever got `true`
/// (or a version) ends it with the matching result.
#[derive(Debug)]
pub struct Flow {
    status: Status,
    /// What showed before a check the app started by itself: back to it when that check fails.
    before: Status,
    by_itself: bool,
    /// The dialog is open.
    asking: bool,
    answered_at: Option<u64>,
    later: Option<Later>,
}

impl Flow {
    pub const fn new() -> Self {
        Flow {
            status: Status::Idle,
            before: Status::Idle,
            by_itself: false,
            asking: false,
            answered_at: None,
            later: None,
        }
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
        !matches!(
            self.status,
            Status::Off | Status::Checking | Status::Downloading { .. } | Status::Installing { .. }
        )
    }

    fn begin(&mut self, by_itself: bool) {
        self.before = std::mem::replace(&mut self.status, Status::Checking);
        self.by_itself = by_itself;
    }

    /// The app started, or is on the screen again: whether to check now.
    pub fn begin_by_itself(&mut self, now: u64) -> bool {
        let fresh = self.answered_at.is_some_and(|at| within(now, at, CHECK_AGAIN));
        if fresh || self.asking || !self.free() {
            return false;
        }
        self.begin(true);
        true
    }

    /// The button: whether to check now. A check the app already runs by itself becomes the
    /// person's: its answer, a failure too, shows in Settings, with no dialog over it.
    pub fn begin_check(&mut self) -> bool {
        if self.free() {
            self.begin(false);
            return true;
        }
        if self.status == Status::Checking {
            self.by_itself = false;
        }
        false
    }

    /// The feed was read: the newer version it has (versionCode and name), if any. Whether to ask
    /// about it in the dialog now; then [`Flow::asked`] ends that.
    pub fn checked(&mut self, now: u64, newer: Option<(u64, &str)>) -> bool {
        self.answered_at = Some(now);
        let Some((code, version)) = newer else {
            self.status = Status::Newest;
            return false;
        };
        self.status = Status::Available {
            version: version.into(),
        };
        let later = self
            .later
            .is_some_and(|l| l.version_code == code && within(now, l.at, LATER));
        self.asking = self.by_itself && !later;
        self.asking
    }

    /// The feed could not be read.
    pub fn check_failed(&mut self) {
        self.status = if self.by_itself {
            std::mem::take(&mut self.before)
        } else {
            Status::NoCheck
        };
    }

    /// The dialog is gone. On *Later*, what to keep so it stays away.
    pub fn asked(&mut self, now: u64, version_code: u64, install: bool) -> Option<Later> {
        self.asking = false;
        if install {
            return None;
        }
        self.later = Some(Later {
            version_code,
            at: now,
        });
        self.later
    }

    /// The *Later* from an earlier start.
    pub fn remember(&mut self, later: Option<Later>) {
        self.later = later;
    }

    /// Install: only a version the app itself found, and one at a time. Its name when it may begin.
    pub fn begin_install(&mut self) -> Option<String> {
        let version = match &self.status {
            Status::Available { version }
            | Status::Handed { version }
            | Status::NoDownload { version }
            | Status::NoInstall { version, .. } => version.clone(),
            _ => return None,
        };
        self.downloading(&version);
        Some(version)
    }

    pub fn downloading(&mut self, version: &str) {
        self.status = Status::Downloading {
            version: version.into(),
        };
    }

    pub fn installing(&mut self, version: &str) {
        self.status = Status::Installing {
            version: version.into(),
        };
    }

    pub fn download_failed(&mut self) {
        if let Status::Downloading { version } = &self.status {
            self.status = Status::NoDownload {
                version: version.clone(),
            };
        }
    }

    /// Android's installer answered: `None` when it has the file, else why not.
    pub fn handed(&mut self, version: &str, why_not: Option<String>) {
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

    fn available(v: &str) -> Status {
        Status::Available { version: v.into() }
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
        assert!(f.checked(T, Some((11, "0.3.0-11"))), "asks");
        let kept = f.asked(T, 11, false);
        assert_eq!(
            kept,
            Some(Later {
                version_code: 11,
                at: T
            })
        );
        assert!(f.begin_by_itself(T + 13 * HOUR));
        assert!(
            !f.checked(T + 13 * HOUR, Some((11, "0.3.0-11"))),
            "the same version"
        );
        assert_eq!(
            f.status(T + 13 * HOUR),
            available("0.3.0-11"),
            "Settings still offers it"
        );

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
    fn install_in_the_dialog_is_no_later() {
        let mut f = Flow::new();
        f.begin_by_itself(T);
        assert!(f.checked(T, Some((11, "0.3.0-11"))));
        assert!(
            !f.begin_by_itself(T + 13 * HOUR),
            "no second dialog over an open one"
        );
        assert_eq!(f.asked(T, 11, true), None);
        assert_eq!(f.begin_install().as_deref(), Some("0.3.0-11"));
    }

    /// The button works whatever *Later* or the 12 hours say, and answers in Settings.
    #[test]
    fn the_button_always_checks_and_never_opens_the_dialog() {
        let mut f = Flow::new();
        f.begin_by_itself(T);
        f.checked(T, Some((11, "0.3.0-11")));
        f.asked(T, 11, false);
        assert!(f.begin_check());
        assert_eq!(f.status(T), Status::Checking);
        assert!(!f.begin_check(), "one at a time");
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
        assert!(f.begin_check());
        f.check_failed();
        assert_eq!(f.status(T), Status::NoCheck);
        // Pressed while the app's own check runs: that check answers the press
        f.begin_by_itself(T);
        assert!(!f.begin_check());
        f.check_failed();
        assert_eq!(f.status(T), Status::NoCheck);
        f.begin_by_itself(T);
        f.begin_check();
        assert!(!f.checked(T, Some((11, "0.3.0-11"))), "no dialog over Settings");
    }

    #[test]
    fn the_newest_version_is_said_only_while_it_is_news() {
        let mut f = Flow::new();
        f.begin_check();
        f.checked(T, None);
        assert_eq!(f.status(T + 60), Status::Newest);
        assert_eq!(f.status(T + NEWEST_FOR), Status::Idle);
    }

    /// The page may only say "install": nothing begins unless the app found a version itself.
    #[test]
    fn install_needs_a_version_the_app_found_and_runs_once() {
        let mut f = Flow::new();
        assert_eq!(f.begin_install(), None);
        f.begin_check();
        assert_eq!(f.begin_install(), None, "while checking");
        f.checked(T, None);
        assert_eq!(f.begin_install(), None, "nothing newer");
        f.begin_check();
        f.checked(T, Some((11, "0.3.0-11")));
        assert_eq!(f.begin_install().as_deref(), Some("0.3.0-11"));
        assert_eq!(f.begin_install(), None, "one download at a time");
        assert!(!f.begin_check() && !f.begin_by_itself(T + 13 * HOUR));
        // Failed: again from the same button
        f.download_failed();
        assert_eq!(f.begin_install().as_deref(), Some("0.3.0-11"));
        f.installing("0.3.0-11");
        assert_eq!(f.begin_install(), None);
        f.handed("0.3.0-11", Some("not allowed".into()));
        assert!(f.begin_install().is_some());
        // Android has it, and the person said no there
        f.handed("0.3.0-11", None);
        assert!(f.begin_install().is_some());
    }

    #[test]
    fn a_build_without_updates_never_begins() {
        let mut f = Flow::new();
        f.off();
        assert!(!f.begin_by_itself(T) && !f.begin_check() && f.begin_install().is_none());
        assert_eq!(f.status(T), Status::Off);
    }

    /// The words the page reads (`appUpdateWords`, crates/pm-web/ui/app/06-engines.js).
    #[test]
    fn the_page_is_told_in_these_words() {
        let v = || "0.3.0-11".to_string();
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
        ] {
            assert_eq!(serde_json::to_string(&st).unwrap(), json);
        }
        assert_eq!(
            event_script(&available("a\"b")),
            r#"window.dispatchEvent(new CustomEvent('pmdesktop:update',{detail:{"state":"available","version":"a\"b"}}));"#
        );
    }
}
