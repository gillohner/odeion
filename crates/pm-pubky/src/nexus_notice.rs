//! Tells Nexus about a person once they did something public.
//!
//! Nexus reads people on other homeservers than its main one only after someone asked it to
//! (`PUT /v0/ingest/{user}`). So after a person's own write under `/pub/social/v1/` or
//! `/pub/pubky.app/` was taken by their homeserver, this asks once, in the background: once per
//! person while the program runs. A repeat after a restart does nothing at Nexus.
//!
//! Off by default: a [`crate::homeserver::NodeHomeserver`] has no notice until a program gives it one,
//! so no library user and no test reaches a real Nexus by accident.

use crate::config::{Network, PmPubkyConfig, DEFAULT_NEXUS_BASE};
use crate::nexus::{NexusClient, NexusError};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::time::Instant;

/// The waits before each further try after a failure that may pass (timeout, 5xx, no connection).
const RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(30),
    Duration::from_secs(5 * 60),
    Duration::from_secs(30 * 60),
];
/// The wait after a 429 without a `Retry-After`, and the bounds of one with it.
const DEFAULT_RETRY_AFTER: Duration = Duration::from_secs(60);
const MIN_RETRY_AFTER: Duration = Duration::from_secs(1);
const MAX_RETRY_AFTER: Duration = Duration::from_secs(3600);

/// Whether Nexus reads what is at this homeserver path.
fn is_nexus_path(path: &str) -> bool {
    ["/pub/social/v1/", "/pub/pubky.app/"]
        .iter()
        .any(|dir| path.strip_prefix(dir).is_some_and(|rest| !rest.is_empty()))
}

/// Asks one Nexus to read the people who did something public. Clones share what was asked.
#[derive(Clone)]
pub struct NexusNotice {
    state: Arc<Mutex<State>>,
}

struct State {
    client: NexusClient,
    /// People (z32 keys) Nexus took, or refused for good.
    done: HashSet<String>,
    /// People a task is asking for, or waiting to: never two for one person.
    active: HashSet<String>,
    /// Nexus's limit counts per caller, so a 429 holds back everyone's request until then.
    held_until: Option<Instant>,
}

impl NexusNotice {
    /// The notice for `config`'s Nexus. `None` on a test network with the default address: its
    /// accounts don't belong in the public index.
    pub fn from_config(config: &PmPubkyConfig) -> Result<Option<Self>, NexusError> {
        let base = config.nexus_base.trim().trim_end_matches('/');
        if config.network == Network::Testnet && base == DEFAULT_NEXUS_BASE {
            return Ok(None);
        }
        Ok(Some(Self {
            state: Arc::new(Mutex::new(State {
                client: NexusClient::for_ingest(config)?,
                done: HashSet::new(),
                active: HashSet::new(),
                held_until: None,
            })),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Go on with `other`'s client (a new contact in the `User-Agent`), and with what was asked so far.
    pub fn take_client_of(&self, other: &NexusNotice) {
        let client = other.state().client.clone();
        self.state().client = client;
    }

    /// `user`'s homeserver took a write of theirs at `path`: ask Nexus to read them when it is one
    /// Nexus reads and it wasn't asked yet. Returns at once.
    pub(crate) fn written(&self, path: &str, user: &str) {
        if !is_nexus_path(path) {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        {
            let mut st = self.state();
            if st.done.contains(user) || !st.active.insert(user.to_string()) {
                return;
            }
        }
        let active = Active {
            notice: self.clone(),
            user: user.to_string(),
        };
        runtime.spawn(active.ask());
    }
}

/// One person's request with its waits; however it ends, the person can be asked for again.
struct Active {
    notice: NexusNotice,
    user: String,
}

impl Drop for Active {
    fn drop(&mut self) {
        self.notice.state().active.remove(&self.user);
    }
}

impl Active {
    async fn ask(self) {
        // Enough to tell people apart in the log, never the whole key
        let who: String = self.user.chars().take(6).collect();
        let mut limited = false;
        let mut waits = RETRY_DELAYS.iter();
        loop {
            // (looked at again after the wait: another person's request can have moved it)
            loop {
                let held = self.notice.state().held_until;
                match held {
                    Some(until) if until > Instant::now() => tokio::time::sleep_until(until).await,
                    _ => break,
                }
            }
            let client = self.notice.state().client.clone();
            match client.ingest(&self.user).await {
                Ok(()) => {
                    self.notice.state().done.insert(self.user.clone());
                    return;
                }
                Err(e) if is_final(&e) => {
                    tracing::warn!(%who, error = %e, "Nexus refused to read this person; not asked again");
                    self.notice.state().done.insert(self.user.clone());
                    return;
                }
                Err(NexusError::RateLimited(after)) => {
                    let wait = after
                        .unwrap_or(DEFAULT_RETRY_AFTER)
                        .clamp(MIN_RETRY_AFTER, MAX_RETRY_AFTER);
                    let until = Instant::now() + wait;
                    {
                        let mut st = self.notice.state();
                        st.held_until = st.held_until.max(Some(until));
                    }
                    if limited {
                        tracing::warn!(%who, "Nexus is busy; asked again after the next public write");
                        return;
                    }
                    limited = true;
                }
                Err(e) => {
                    let Some(wait) = waits.next() else {
                        tracing::warn!(%who, error = %e, "Nexus not reached; asked again after the next public write");
                        return;
                    };
                    tracing::debug!(%who, error = %e, "Nexus not reached; trying again in {} s", wait.as_secs());
                    tokio::time::sleep(*wait).await;
                }
            }
        }
    }
}

/// An answer that stays the same however often Nexus is asked: not a key, a blocked homeserver, or
/// a Nexus without this route.
fn is_final(e: &NexusError) -> bool {
    matches!(
        e,
        NexusError::RouteUnavailable
            | NexusError::Status {
                status: 400 | 403,
                ..
            }
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::{Path, Request};
    use axum::http::{HeaderValue, Method, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::any;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const USER_A: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
    const USER_B: &str = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";

    const FOLLOW: &str = "/pub/social/v1/follows/x.json";

    #[derive(Clone, Debug)]
    struct ScriptedReply {
        status: StatusCode,
        retry_after: Option<String>,
        body: String,
    }

    impl ScriptedReply {
        fn ok() -> Self {
            Self {
                status: StatusCode::OK,
                retry_after: None,
                body: String::new(),
            }
        }

        fn status(status: StatusCode) -> Self {
            Self {
                status,
                retry_after: None,
                body: String::new(),
            }
        }

        fn rate_limit(retry_after: Option<&str>) -> Self {
            Self {
                status: StatusCode::TOO_MANY_REQUESTS,
                retry_after: retry_after.map(str::to_string),
                body: String::new(),
            }
        }
    }

    struct StandInNexus {
        calls: Mutex<Vec<String>>,
        bad_requests: AtomicUsize,
        replies: Mutex<VecDeque<ScriptedReply>>,
        notify: tokio::sync::Notify,
    }

    impl StandInNexus {
        fn new(replies: Vec<ScriptedReply>) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                bad_requests: AtomicUsize::new(0),
                replies: Mutex::new(replies.into()),
                notify: tokio::sync::Notify::new(),
            })
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    async fn spawn_standin(state: Arc<StandInNexus>) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let st_ingest = state.clone();
        let st_fallback = state.clone();
        let app = axum::Router::new()
            .route(
                "/v0/ingest/{user}",
                any(move |Path(user): Path<String>, req: Request| {
                    let st = st_ingest.clone();
                    async move {
                        if req.method() != Method::PUT {
                            st.bad_requests.fetch_add(1, Ordering::SeqCst);
                            return StatusCode::METHOD_NOT_ALLOWED.into_response();
                        }
                        let is_z32 =
                            user.len() == 52 && user.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9'));
                        if !is_z32 {
                            st.bad_requests.fetch_add(1, Ordering::SeqCst);
                            return (StatusCode::BAD_REQUEST, "bad id").into_response();
                        }
                        st.calls.lock().unwrap().push(user);
                        let reply = st
                            .replies
                            .lock()
                            .unwrap()
                            .pop_front()
                            .unwrap_or_else(ScriptedReply::ok);
                        st.notify.notify_waiters();
                        let mut resp = (reply.status, reply.body).into_response();
                        if let Some(ra) = reply.retry_after {
                            resp.headers_mut()
                                .insert("retry-after", HeaderValue::from_str(&ra).unwrap());
                        }
                        resp
                    }
                }),
            )
            .fallback(move || {
                let st = st_fallback.clone();
                async move {
                    st.bad_requests.fetch_add(1, Ordering::SeqCst);
                    StatusCode::BAD_REQUEST
                }
            });
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        format!("http://127.0.0.1:{port}")
    }

    fn notice_for(base: &str) -> NexusNotice {
        let cfg = PmPubkyConfig {
            nexus_base: base.into(),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        NexusNotice::from_config(&cfg).unwrap().unwrap()
    }

    async fn wait_for_calls(st: &StandInNexus, expected: usize) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while st.calls.lock().unwrap().len() < expected {
            if tokio::time::Instant::now() >= deadline {
                panic!("timed out waiting for {expected} calls, got {:?}", st.calls());
            }
            tokio::select! {
                _ = st.notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(5)) => {}
            }
        }
    }

    /// With the clock paused: until Nexus was asked `n` times and the answer was read (10 s of the
    /// machine's own time at most).
    async fn asked(st: &StandInNexus, n: usize) {
        let start = std::time::Instant::now();
        while st.calls().len() < n {
            assert!(
                start.elapsed() < Duration::from_secs(10),
                "asked {:?}, not {n} times",
                st.calls()
            );
            tokio::task::yield_now().await;
        }
        settle().await;
        assert_eq!(st.calls().len(), n);
    }

    /// With the clock paused: let the background task and the stand-in do what they can now.
    async fn settle() {
        for _ in 0..10 {
            std::thread::sleep(Duration::from_millis(2));
            for _ in 0..200 {
                tokio::task::yield_now().await;
            }
        }
    }

    #[test]
    fn path_rule_table() {
        let cases = [
            ("/pub/social/v1/tags/001.json", true),
            ("/pub/social/v1/posts/abc/def.json", true),
            ("/pub/social/v1/follows/xyz.json", true),
            ("/pub/pubky.app/follows/xyz", true),
            ("/pub/pubky.app/posts/abc", true),
            // Near misses and paths Nexus does not read
            ("/pub/social/v10/tags/001.json", false),
            ("/pub/pubky.application/tags/001.json", false),
            ("/pub/social/v1", false),
            ("/pub/social/v1/", false),
            ("/pub/pubky.app", false),
            ("/pub/pubky.app/", false),
            ("/priv/social/v1/posts/abc/def.json", false),
            ("/priv/social/v1/bookmarks/abc.json", false),
            ("/priv/pubky.music/settings.json", false),
            ("/pub/pubky.music/tags/001.json", false),
            ("/pub/music/v1/posts/abc/def.json", false),
            ("/priv/music/v1/posts/abc/def.json", false),
            ("", false),
        ];
        for (path, expected) in cases {
            assert_eq!(is_nexus_path(path), expected, "path: {path}");
        }
    }

    #[test]
    fn config_off_on_testnet_default_and_rejects_non_http() {
        let testnet_default = PmPubkyConfig {
            network: Network::Testnet,
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        assert!(NexusNotice::from_config(&testnet_default).unwrap().is_none());

        let testnet_custom = PmPubkyConfig {
            network: Network::Testnet,
            nexus_base: "http://127.0.0.1:9999".into(),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        assert!(NexusNotice::from_config(&testnet_custom).unwrap().is_some());

        for bad in ["", "ftp://example.org", "javascript:alert(1)", "not-a-url"] {
            let cfg = PmPubkyConfig {
                nexus_base: bad.into(),
                user_agent_contact: "test@example.org".into(),
                ..Default::default()
            };
            assert!(NexusNotice::from_config(&cfg).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn one_call_per_account_and_address_and_two_accounts_make_two() {
        let st1 = StandInNexus::new(vec![]);
        let base1 = spawn_standin(st1.clone()).await;
        let st2 = StandInNexus::new(vec![]);
        let base2 = spawn_standin(st2.clone()).await;

        let n1 = notice_for(&base1);
        n1.written("/pub/social/v1/tags/1.json", USER_A);
        wait_for_calls(&st1, 1).await;
        // Let the background task settle into `done` before the second write.
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Repeated call for same account and address does nothing
        n1.written("/pub/pubky.app/follows/x", USER_A);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(st1.calls(), vec![USER_A]);

        // Second account triggers a second call
        n1.written("/pub/social/v1/tags/2.json", USER_B);
        wait_for_calls(&st1, 2).await;
        assert_eq!(st1.calls(), vec![USER_A, USER_B]);
        assert_eq!(st1.bad_requests.load(Ordering::SeqCst), 0);

        // Different Nexus address calls once for USER_A
        let n2 = notice_for(&base2);
        n2.written("/pub/social/v1/tags/1.json", USER_A);
        wait_for_calls(&st2, 1).await;
        assert_eq!(st2.calls(), vec![USER_A]);
    }

    #[tokio::test]
    async fn two_writes_at_once_send_one_call() {
        let st = StandInNexus::new(vec![]);
        let base = spawn_standin(st.clone()).await;
        let notice = notice_for(&base);

        for _ in 0..10 {
            notice.written("/pub/social/v1/tags/1.json", USER_A);
        }
        wait_for_calls(&st, 1).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(st.calls(), vec![USER_A]);
    }

    #[tokio::test]
    async fn refusals_are_final() {
        for status in [400, 403, 404, 405] {
            let st = StandInNexus::new(vec![ScriptedReply::status(StatusCode::from_u16(status).unwrap())]);
            let notice = notice_for(&spawn_standin(st.clone()).await);
            tokio::time::pause();
            notice.written(FOLLOW, USER_A);
            asked(&st, 1).await;
            // Not by itself, and not after the next public write
            tokio::time::advance(Duration::from_secs(3600)).await;
            settle().await;
            assert_eq!(st.calls().len(), 1, "{status} tried again");
            notice.written(FOLLOW, USER_A);
            settle().await;
            assert_eq!(st.calls().len(), 1, "{status} asked again");
            tokio::time::resume();
        }
    }

    #[tokio::test]
    async fn a_429_holds_everyone_until_retry_after() {
        let st = StandInNexus::new(vec![ScriptedReply::rate_limit(Some("45"))]);
        let notice = notice_for(&spawn_standin(st.clone()).await);
        tokio::time::pause();
        notice.written(FOLLOW, USER_A);
        asked(&st, 1).await;
        tokio::time::advance(Duration::from_secs(10)).await;
        notice.written(FOLLOW, USER_B);
        settle().await;
        assert_eq!(st.calls(), vec![USER_A], "the other person was not held back");
        tokio::time::advance(Duration::from_secs(34)).await;
        settle().await;
        assert_eq!(st.calls(), vec![USER_A], "asked before Retry-After");
        tokio::time::advance(Duration::from_secs(2)).await;
        asked(&st, 3).await;
        let mut after = st.calls()[1..].to_vec();
        after.sort();
        assert_eq!(after, vec![USER_A, USER_B]);
    }

    #[tokio::test]
    async fn a_429_is_tried_once_more_within_its_bounds() {
        // (Retry-After, the wait kept)
        for (header, wait) in [
            (None, 60),
            (Some("0"), 1),
            (Some("Wed, 21 Oct 2026 07:28:00 GMT"), 60),
            (Some("999999"), 3600),
        ] {
            let st = StandInNexus::new(vec![
                ScriptedReply::rate_limit(header),
                ScriptedReply::rate_limit(Some("5")),
            ]);
            let notice = notice_for(&spawn_standin(st.clone()).await);
            tokio::time::pause();
            notice.written(FOLLOW, USER_A);
            asked(&st, 1).await;
            tokio::time::advance(Duration::from_millis(wait * 1000 - 500)).await;
            settle().await;
            assert_eq!(st.calls().len(), 1, "{header:?} asked too early");
            tokio::time::advance(Duration::from_secs(1)).await;
            asked(&st, 2).await;
            // The second 429 ends it, until the next public write
            tokio::time::advance(Duration::from_secs(4000)).await;
            settle().await;
            assert_eq!(st.calls().len(), 2, "{header:?} asked on");
            notice.written(FOLLOW, USER_A);
            asked(&st, 3).await;
            tokio::time::resume();
        }
    }

    #[tokio::test]
    async fn a_failing_nexus_is_asked_three_more_times() {
        let st = StandInNexus::new(
            [500, 502, 503, 500]
                .map(|s| ScriptedReply::status(StatusCode::from_u16(s).unwrap()))
                .to_vec(),
        );
        let notice = notice_for(&spawn_standin(st.clone()).await);
        tokio::time::pause();
        notice.written(FOLLOW, USER_A);
        asked(&st, 1).await;
        // A write meanwhile starts no second request
        notice.written(FOLLOW, USER_A);
        for (n, wait) in [(2, 30), (3, 5 * 60), (4, 30 * 60)] {
            tokio::time::advance(Duration::from_millis(wait * 1000 - 500)).await;
            settle().await;
            assert_eq!(st.calls().len(), n - 1, "asked before {wait} s");
            tokio::time::advance(Duration::from_secs(1)).await;
            asked(&st, n).await;
        }
        tokio::time::advance(Duration::from_secs(4000)).await;
        settle().await;
        assert_eq!(st.calls().len(), 4, "asked on");
        notice.written(FOLLOW, USER_A);
        asked(&st, 5).await;
    }

    #[tokio::test]
    async fn failure_logs_only_first_six_chars_never_full_key() {
        struct Capture(Arc<Mutex<Vec<String>>>);
        impl tracing::Subscriber for Capture {
            fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn event(&self, event: &tracing::Event<'_>) {
                struct Visitor(String);
                impl tracing::field::Visit for Visitor {
                    fn record_debug(&mut self, field: &tracing::field::Field, val: &dyn std::fmt::Debug) {
                        self.0.push_str(&format!("{}={val:?} ", field.name()));
                    }
                }
                let mut v = Visitor(String::new());
                event.record(&mut v);
                self.0.lock().unwrap().push(v.0);
            }
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
        }

        let st = StandInNexus::new(vec![ScriptedReply {
            status: StatusCode::FORBIDDEN,
            retry_after: None,
            body: format!("blocked {USER_A}"),
        }]);
        let base = spawn_standin(st.clone()).await;
        let notice = notice_for(&base);
        let logs = Arc::new(Mutex::new(Vec::new()));
        let _guard = tracing::subscriber::set_default(Capture(logs.clone()));

        notice.written(FOLLOW, USER_A);
        wait_for_calls(&st, 1).await;
        tokio::time::sleep(Duration::from_millis(100)).await;

        // Nobody listens there: the request's own error names its address
        let gone = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = gone.local_addr().unwrap().port();
        drop(gone);
        notice_for(&format!("http://127.0.0.1:{port}")).written(FOLLOW, USER_A);
        let start = std::time::Instant::now();
        while !logs.lock().unwrap().iter().any(|l| l.contains("transport")) {
            assert!(
                start.elapsed() < Duration::from_secs(10),
                "no line for a Nexus that is away"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let all = logs.lock().unwrap().join("\n");
        assert!(all.contains("o3ftku"), "expected 6-char prefix in logs: {all}");
        assert!(!all.contains(USER_A), "full key leaked to logs: {all}");
    }
}
