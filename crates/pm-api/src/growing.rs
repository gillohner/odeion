//! A whole track fetched for a browser (or the app's player), answered while it is still coming.
//!
//! The node's stream routes keep whole tracks (with a length and byte ranges, so the player seeks
//! in them like a file), and used to answer only once the whole track was in: tens of seconds
//! before the first sound of a big hi-res file. Now the fetch runs on its own, one per track and
//! person however many asks join it, and an ask that waited `WHOLE_WITHIN` for it to finish is
//! answered from the start as it comes (no length: that one play can't seek; the next, from the
//! whole track, can). Where the service says no length (TIDAL's segments), an ask that can't be
//! answered without one (Safari's first, `bytes=0-1`) has it found meanwhile
//! (`Fetch::offer_total`). A length once said holds, or the answers end as broken off.
//!
//! A track is in memory while it is fetched and until its last answer is sent, so each takes a
//! place ([`Streams`]): `PLACES_EACH` for one person, `PLACES` for the node. A device needs two
//! (this song and the next), and a third while it changes songs: the app opens the new one before
//! it lets the old ones go. A few more than `PLACES` are there for someone with none open and for
//! the owner. An answer is never cut short for its place, however slowly it is read: a paused
//! browser tab is one. Past the limit an ask waits `PLACE_WITHIN`, then gets 503.

use axum::body::Body;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

/// How long an ask waits for the whole track before it is answered as it comes.
pub(crate) const WHOLE_WITHIN: std::time::Duration = std::time::Duration::from_secs(3);

/// `WHOLE_WITHIN` in ms for tests (0: the real one).
pub static WHOLE_WITHIN_MS_FOR_TESTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn whole_within() -> std::time::Duration {
    match WHOLE_WITHIN_MS_FOR_TESTS.load(std::sync::atomic::Ordering::Relaxed) {
        0 => WHOLE_WITHIN,
        ms => std::time::Duration::from_millis(ms),
    }
}

/// The most tracks one person has fetched or sent at once: on three devices, this song, the next
/// and the one being changed to.
pub(crate) const PLACES_EACH: usize = 9;

/// The tracks everyone on the node shares.
pub(crate) const PLACES: usize = 24;

/// How many more there are for someone with no track open once those are taken: a few people with
/// many open (paused ones count) don't keep everyone else from playing. (Extra ones the owner has
/// count in these.) One each: whoever has only such a place starts another song once the app has let
/// the first one go, so its first try may be refused and the next one, moments later, not.
const FOR_A_FIRST: usize = 3;

/// How many more than these the owner has.
const FOR_THE_OWNER: usize = 3;

/// How many of either are left for songs started by hand: a next song asked for ahead of time
/// (`x-pm-ahead`) gets none of these.
const BY_HAND: usize = 3;

/// With every place taken, how long a fetch nobody waits for goes on (a player that seeks closes
/// its answer a moment before it asks again).
const ALONE_FOR: std::time::Duration = std::time::Duration::from_millis(500);

/// How long an ask that ended a fetch gives it to be gone before it ends another (one that waits
/// for the service's own answer ends only with it).
const ENDING_FOR: std::time::Duration = std::time::Duration::from_secs(1);

/// How long an ask waits for a place: a song just skipped gives its place back well within it.
const PLACE_WITHIN: std::time::Duration = std::time::Duration::from_secs(3);

/// What `Retry-After` says to an ask that got no place.
const COME_BACK_S: u64 = 5;

/// Every place is taken.
#[derive(Debug)]
struct Full;

/// Why `join_or_start` / `kept` could not start or continue for this ask.
#[derive(Debug)]
pub(crate) enum StartErr {
    Full,
    Overtaken,
}

impl From<Full> for StartErr {
    fn from(_: Full) -> Self {
        Self::Full
    }
}

/// 409 for an older play ask overtaken by a newer one from the same player.
pub(crate) fn overtaken() -> Response {
    crate::ApiError::new(axum::http::StatusCode::CONFLICT, "a newer song choice came first").into_response()
}

/// 503 with `Retry-After`, for an ask that got no place.
pub(crate) fn come_back_later() -> Response {
    let mut r = crate::ApiError::new(
        axum::http::StatusCode::SERVICE_UNAVAILABLE,
        "Too many songs are open at once. Stop one, or try again in a few seconds.",
    )
    .into_response();
    r.headers_mut()
        .insert(header::RETRY_AFTER, axum::http::HeaderValue::from(COME_BACK_S));
    r
}

/// The places taken.
#[derive(Default)]
struct Taken {
    all: Has,
    /// By person (`Who::tag`).
    each: HashMap<String, Has>,
    /// The newest place of each track, for further answers from the same bytes.
    tracks: HashMap<String, Weak<Place>>,
}

/// How many places are taken, and how many of them were given when the [`PLACES`] everyone shares
/// were taken (for a next song asked for ahead: all but [`BY_HAND`] of them). These don't count
/// against the others, who can still change songs.
#[derive(Clone, Copy, Default)]
struct Has {
    places: usize,
    extra: usize,
}

impl Taken {
    /// Whether the node has a place for `ask`, however many the person has: one of those everyone
    /// shares (`Some(false)`), or an extra one (`Some(true)`).
    fn node_has(&self, ask: &Ask<'_>) -> Option<bool> {
        if self.all.places - self.all.extra + ask.left() < PLACES {
            return Some(false);
        }
        let most = if ask.owner {
            PLACES + FOR_A_FIRST + FOR_THE_OWNER
        } else if !self.each.contains_key(ask.who) {
            PLACES + FOR_A_FIRST
        } else {
            return None;
        };
        (self.all.places + ask.left() < most).then_some(true)
    }

    /// Whether the person has all the places one person gets.
    fn person_full(&self, ask: &Ask<'_>) -> bool {
        self.each
            .get(ask.who)
            .is_some_and(|has| has.places + ask.left() >= PLACES_EACH)
    }

    fn add(&mut self, who: &str, extra: bool) {
        for has in [&mut self.all, self.each.entry(who.to_string()).or_default()] {
            has.places += 1;
            has.extra += usize::from(extra);
        }
    }

    /// One of `who`'s is given back: a shared one while they have any, so that someone who stops a
    /// song can start another.
    fn give_back(&mut self, who: &str) {
        let Some(has) = self.each.get_mut(who) else {
            return;
        };
        let extra = has.extra == has.places;
        for has in [has, &mut self.all] {
            has.places -= 1;
            has.extra -= usize::from(extra);
        }
        if self.each.get(who).is_some_and(|has| has.places == 0) {
            self.each.remove(who);
        }
    }
}

/// One track's place, given back when this is dropped: it is kept by the fetch, and by every
/// answer made of the track's bytes.
struct Place {
    taken: Arc<Mutex<Taken>>,
    who: String,
    track: String,
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut t = self.taken.lock().unwrap_or_else(|e| e.into_inner());
        t.give_back(&self.who);
        // (a newer fetch of the track may have its own place there)
        if t.tracks.get(&self.track).is_some_and(|p| p.strong_count() == 0) {
            t.tracks.remove(&self.track);
        }
    }
}

/// A track's bytes with what keeps its place (the place, or the fetch that has it): whoever still
/// has a part of them, the connection's own write buffer too, keeps the place.
struct Placed {
    bytes: bytes::Bytes,
    _keeps: Arc<dyn std::any::Any + Send + Sync>,
}

impl AsRef<[u8]> for Placed {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

fn placed(bytes: impl Into<bytes::Bytes>, keeps: Arc<dyn std::any::Any + Send + Sync>) -> bytes::Bytes {
    bytes::Bytes::from_owner(Placed {
        bytes: bytes.into(),
        _keeps: keeps,
    })
}

/// How a fetch is getting on: bytes in so far, and how it ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Progress {
    Running(usize),
    Done,
    Failed(String),
}

/// One track being fetched: the bytes so far (then the whole track, shared), and its progress
/// for those who wait.
pub(crate) struct Fetch {
    bytes: Mutex<(Vec<u8>, Option<bytes::Bytes>)>,
    progress: tokio::sync::watch::Sender<Progress>,
    mime: Mutex<String>,
    /// Set once nobody waits for it, or its place went to another song: it stops at its next chunk.
    cancel: Arc<std::sync::atomic::AtomicBool>,
    /// Since when nobody waits for it, as last looked at ([`Fetch::alone_for`]).
    alone: Mutex<Option<std::time::Instant>>,
    since: std::time::Instant,
    place: Arc<Place>,
    /// Until when a closed range (`Range: bytes=0-1`, etc., ending before the end) keeps the fetch
    /// alive between the range closing and a follow-up range.
    probe_hold: Mutex<Option<std::time::Instant>>,
    /// The whole track's length, when the service says or it was found (then an ask answered as it
    /// comes has a length and ranges: the player seeks, and starts where a song was, on its first
    /// play).
    total: Mutex<Option<u64>>,
    /// How that length is found when the service doesn't say it.
    finding: Mutex<Finding>,
    /// `total` was found, not said by the service: no ask is told with it that it is past the end (a
    /// 416 can't be taken back).
    found: std::sync::atomic::AtomicBool,
    /// The bytes were not as many as `total` said.
    wrong_total: std::sync::atomic::AtomicBool,
    me: Weak<Fetch>,
    /// Asked ahead of time (the app player's next song): it may wait for the account's download
    /// under way however long that takes, so no first-byte limit.
    ahead: bool,
    /// The players that asked for it (`None`: one that gives no name). A newer choice of one of
    /// them ends it only when no other is among them: another device may be listening too.
    players: Mutex<std::collections::HashSet<Option<String>>>,
}

/// Finding a track's length, which takes asks of its own: only once someone can't do without it.
#[derive(Default)]
struct Finding {
    wanted: bool,
    /// The length found for this track before was wrong: none is found again.
    off: bool,
    find: Option<Box<dyn FnOnce() -> Option<u64> + Send>>,
}

/// How a fetch ends whose bytes were not as many as its length said.
const WRONG_TOTAL: &str = "the song is not as long as the service said";

/// How many tracks with a wrong length are remembered.
const WRONG_KEPT: usize = 64;

/// How many players' newest choices are remembered.
const PLAYERS_KEPT: usize = 1024;

/// The most room made at once for a track of a known length.
const RESERVE_MAX: u64 = 1 << 30;

/// How long a fetch nobody waits for goes on (a skip lets the account's next fetch go soon).
const UNWANTED_FOR: std::time::Duration = std::time::Duration::from_secs(2);

/// How long a closed range ending before the track's end keeps a fetch alive between the range
/// closing and a follow-up range.
const PROBE_GRACE: std::time::Duration = std::time::Duration::from_secs(3);

/// How long an ask waits for the first bytes of a track.
const FIRST_WITHIN: std::time::Duration = std::time::Duration::from_secs(30);

impl Fetch {
    fn give_up(&self) {
        *self.probe_hold.lock().expect("probe_hold") = None;
        self.cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        pm_sources::readahead::wake();
    }

    fn in_probe_grace(&self) -> bool {
        !self.given_up()
            && self
                .probe_hold
                .lock()
                .expect("probe_hold")
                .is_some_and(|u| std::time::Instant::now() < u)
    }

    fn note_range_probe(&self) {
        if self.given_up() {
            return;
        }
        *self.probe_hold.lock().expect("probe_hold") = Some(std::time::Instant::now() + PROBE_GRACE);
    }

    fn clear_probe_grace(&self) {
        *self.probe_hold.lock().expect("probe_hold") = None;
    }

    /// Give it up unless some of it has come; `false` if it has.
    fn give_up_unsent(&self) -> bool {
        // (under the lock `push` adds under: either its bytes are here, or it sees the end)
        let b = self.bytes.lock().expect("fetch bytes");
        let unsent = b.0.is_empty() && b.1.is_none();
        if unsent {
            self.give_up();
        }
        unsent
    }

    /// Another ask for it, by `player`.
    fn heard_by(&self, player: Option<&str>) {
        let mut players = self.players.lock().expect("fetch players");
        players.insert(player.map(str::to_string));
    }

    /// `player` went on to another song: whether nobody else asked for this one.
    fn left_by(&self, player: &str) -> bool {
        let mut players = self.players.lock().expect("fetch players");
        players.remove(&Some(player.to_string())) && players.is_empty()
    }

    /// How long nobody has waited for it, ignoring any active closed-range hold.
    fn alone_raw_for(&self) -> std::time::Duration {
        let mut alone = self.alone.lock().expect("fetch alone");
        if self.progress.receiver_count() > 0 {
            *alone = None;
            return Default::default();
        }
        alone.get_or_insert_with(std::time::Instant::now).elapsed()
    }

    /// How long nobody has waited for it, as far as it was looked at (zero during a closed-range
    /// hold from [`Fetch::note_range_probe`]).
    fn alone_for(&self) -> std::time::Duration {
        let d = self.alone_raw_for();
        if self.in_probe_grace() {
            return Default::default();
        }
        d
    }

    fn given_up(&self) -> bool {
        self.cancel.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The track's media type, once the fetch knows it (before its first bytes).
    pub(crate) fn set_mime(&self, mime: &str) {
        *self.mime.lock().expect("fetch mime") = mime.to_string();
    }

    /// Add `chunk` to the bytes; `false` once it is given up (nobody has waited for it for a
    /// while, or its place went to another song), so the fetch can stop. Given up before, it adds
    /// and says nothing: an ask still there hears how it ended, not a song that breaks off.
    pub(crate) fn push(&self, chunk: &[u8]) -> bool {
        let n = {
            let mut b = self.bytes.lock().expect("fetch bytes");
            if self.given_up() {
                return false;
            }
            b.0.extend_from_slice(chunk);
            b.0.len()
        };
        self.progress.send_replace(Progress::Running(n));
        !self.given_up()
    }

    /// Bytes `from..` up to `max`, as they are now.
    fn slice(&self, from: usize, max: usize) -> Vec<u8> {
        let b = self.bytes.lock().expect("fetch bytes");
        let all: &[u8] = match &b.1 {
            Some(whole) => whole,
            None => &b.0,
        };
        all.get(from..all.len().min(from.saturating_add(max)))
            .unwrap_or_default()
            .to_vec()
    }

    /// The whole track, once the fetch has ended well (shared, never copied).
    pub(crate) fn whole(&self) -> Option<bytes::Bytes> {
        self.bytes.lock().expect("fetch bytes").1.clone()
    }

    /// The bytes are the whole track; `None` when they are not as many as was said.
    fn finish(&self) -> Option<bytes::Bytes> {
        let mut b = self.bytes.lock().expect("fetch bytes");
        if self.total().is_some_and(|t| t != b.0.len() as u64) {
            self.wrong_total.store(true, std::sync::atomic::Ordering::SeqCst);
            return None;
        }
        let v = std::mem::take(&mut b.0);
        let whole = bytes::Bytes::from(v);
        b.1 = Some(whole.clone());
        Some(whole)
    }

    /// The whole track's length in bytes, once the fetch knows it (before its first bytes); room
    /// for it is made at once (no doubling while it comes), up to `RESERVE_MAX`.
    pub(crate) fn set_total(&self, total: Option<u64>) {
        let mut b = self.bytes.lock().expect("fetch bytes");
        self.total_is(&mut b.0, total);
    }

    fn total_is(&self, bytes: &mut Vec<u8>, total: Option<u64>) {
        if let Some(t) = total.filter(|t| *t <= RESERVE_MAX) {
            bytes.reserve_exact((t as usize).saturating_sub(bytes.len()));
        }
        *self.total.lock().expect("fetch total") = total;
    }

    /// The service doesn't say the length, but `find` can find it: blocking, with asks of its own,
    /// until the fetch is given up ([`pm_sources::readahead::set_cancel`]). It runs beside the
    /// fetch, once at most, and only when an ask needs the length ([`Fetch::want_total`]).
    pub(crate) fn offer_total(&self, find: impl FnOnce() -> Option<u64> + Send + 'static) {
        self.finding.lock().expect("fetch finding").find = Some(Box::new(find));
        self.find_total();
    }

    /// An ask needs the length to be answered before the track is whole.
    fn want_total(&self) {
        self.finding.lock().expect("fetch finding").wanted = true;
        self.find_total();
    }

    fn find_total(&self) {
        let find = {
            let mut finding = self.finding.lock().expect("fetch finding");
            if !finding.wanted || finding.off {
                return;
            }
            finding.find.take()
        };
        let Some(find) = find else { return };
        let (me, cancel) = (self.me.clone(), self.cancel.clone());
        // (no thread to be had: the ask waits for the whole track)
        let _ = std::thread::Builder::new()
            .name("track-length".into())
            .spawn(move || {
                let total = pm_sources::readahead::with_context(Some(cancel), false, find);
                if let (Some(total), Some(f)) = (total, me.upgrade()) {
                    f.total_found(total);
                }
            });
    }

    /// The length, found while the track comes: those who wait look again.
    fn total_found(&self, total: u64) {
        {
            let mut b = self.bytes.lock().expect("fetch bytes");
            // (whole meanwhile, or longer already: said to nobody)
            if b.1.is_some() || self.given_up() || total == 0 || b.0.len() as u64 > total {
                return;
            }
            self.found.store(true, std::sync::atomic::Ordering::SeqCst);
            self.total_is(&mut b.0, Some(total));
        }
        self.progress.send_modify(|_| {});
    }

    /// Whether an ask from `start` can be told now that it is past the track's end.
    fn past_end(&self, start: u64, total: u64) -> bool {
        (total == 0 || start >= total) && !self.found.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn total(&self) -> Option<u64> {
        *self.total.lock().expect("fetch total")
    }

    fn mime(&self) -> String {
        self.mime.lock().expect("fetch mime").clone()
    }
}

/// What is asked for.
#[derive(Clone, Copy)]
pub(crate) struct Ask<'a> {
    /// The fetch asks join: one per key.
    pub(crate) key: &'a str,
    /// Whose place it takes: the person themselves (`Who::own`), whichever sign-in it plays with.
    pub(crate) who: &'a str,
    /// That person is the node's owner.
    pub(crate) owner: bool,
    /// The track, as [`Streams::kept`] names it.
    pub(crate) track: &'a str,
    pub(crate) mime: &'a str,
    /// The app player's next song, asked for while one plays.
    pub(crate) ahead: bool,
    /// Single-player stream replacement id (`x-pm-player` / `pmp`) and monotonic click seq.
    pub(crate) player: Option<&'a str>,
    pub(crate) seq: Option<u64>,
}

impl Ask<'_> {
    /// How many places it has to leave for songs started by hand.
    fn left(&self) -> usize {
        if self.ahead {
            BY_HAND
        } else {
            0
        }
    }
}

#[derive(Default)]
struct Fetches {
    running: HashMap<String, Arc<Fetch>>,
    /// Ended well, while an answer of theirs is still being sent: asked for again (a player that
    /// lost its connection), the track is there and needs no other place.
    ended: HashMap<String, Weak<Fetch>>,
}

/// The node's tracks under way, and the places they and their answers take.
#[derive(Default)]
pub struct Streams {
    fetches: Arc<Mutex<Fetches>>,
    taken: Arc<Mutex<Taken>>,
    /// By person and player: the newest choice heard, and when.
    player_seq: Mutex<HashMap<(String, String), (u64, std::time::Instant)>>,
    /// The fetches (by key) whose bytes were not as many as was said, the last [`WRONG_KEPT`]: no
    /// length is found for them again, so an ask that needs one waits for the whole track.
    wrong_total: Arc<Mutex<std::collections::VecDeque<String>>>,
}

/// An ask's wait for a place: since it began, or since it ended another fetch for it.
struct Wait {
    since: std::time::Instant,
    ended: bool,
}

impl Default for Wait {
    fn default() -> Self {
        Self {
            since: std::time::Instant::now(),
            ended: false,
        }
    }
}

/// What `get` finds, asked again for [`PLACE_WITHIN`].
async fn within<T>(mut get: impl FnMut() -> Option<T>) -> Result<T, Full> {
    let until = tokio::time::Instant::now() + PLACE_WITHIN;
    loop {
        if let Some(t) = get() {
            return Ok(t);
        }
        if tokio::time::Instant::now() >= until {
            return Err(Full);
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

impl Streams {
    /// A place for `ask`, if there is one; `share`: the one its track has already.
    fn take(&self, ask: &Ask<'_>, share: bool) -> Option<Arc<Place>> {
        let Ask { who, track, .. } = *ask;
        let mut t = self.taken.lock().unwrap_or_else(|e| e.into_inner());
        if share {
            if let Some(p) = t.tracks.get(track).and_then(Weak::upgrade) {
                return Some(p);
            }
        }
        let extra = t.node_has(ask)?;
        if t.person_full(ask) {
            return None;
        }
        t.add(who, extra);
        let place = Arc::new(Place {
            taken: self.taken.clone(),
            who: who.to_string(),
            track: track.to_string(),
        });
        t.tracks.insert(track.to_string(), Arc::downgrade(&place));
        Some(place)
    }

    /// The places taken (tests wait for a number of them).
    #[cfg(test)]
    pub(crate) fn places_taken(&self) -> usize {
        self.taken.lock().unwrap().all.places
    }

    /// All the places there are for anyone but the owner, taken by other people until dropped.
    #[cfg(test)]
    pub(crate) async fn full_but_for_the_owner(&self) -> Vec<bytes::Bytes> {
        let mut held = Vec::new();
        for n in 0..PLACES + FOR_A_FIRST {
            let who = if n < PLACES {
                format!("someone {}", n / PLACES_EACH)
            } else {
                format!("someone new {n}")
            };
            let track = format!("{who}/{n}");
            let ask = Ask {
                key: &track,
                who: &who,
                owner: false,
                track: &track,
                mime: "",
                ahead: false,
                player: None,
                seq: None,
            };
            let song = || Some((bytes::Bytes::from_static(b"song"), String::new()));
            held.push(self.kept(ask, song).await.unwrap().unwrap().0);
        }
        held
    }

    /// End what `ask` could have the place of: the fetches nobody waits for, without their usual
    /// grace; and for a song started by hand, one at a time, this person's oldest other one of
    /// which nothing has come yet: someone going through songs wants the last one, and the app's
    /// asks for those before it are still there.
    fn make_room(&self, fetches: &Fetches, ask: &Ask<'_>, wait: &mut Wait) {
        let node_full = self
            .taken
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .node_has(ask)
            .is_none();
        for f in fetches.running.values() {
            if (node_full || f.place.who == ask.who) && f.alone_raw_for() >= ALONE_FOR {
                f.give_up();
            }
        }
        let mine = || fetches.running.values().filter(|f| f.place.who == ask.who);
        let ending = wait.ended || mine().any(|f| f.given_up() || f.progress.receiver_count() == 0);
        if ask.ahead || (ending && wait.since.elapsed() < ENDING_FOR) {
            return;
        }
        let oldest = mine()
            .filter(|f| !f.ahead && !f.given_up() && *f.progress.borrow() == Progress::Running(0))
            .min_by_key(|f| f.since);
        // (one whose first bytes came just now plays on; the next try looks again)
        if oldest.is_some_and(|f| f.give_up_unsent()) {
            *wait = Wait {
                since: std::time::Instant::now(),
                ended: true,
            };
        }
    }

    /// Before an ask is answered: one of a player whose newer choice was heard already is refused.
    /// A newer choice than any heard so far (a higher `seq`, no early ask) ends the fetches only this
    /// player listens to, and those nobody waits for any more (a moment without a listener is another
    /// device between two asks, unless a closed range holds it), so it takes the account's turn. An
    /// ask of the same choice again never does: a seek, a part read on, the next song opened by itself.
    fn prepare(&self, ask: &Ask<'_>) -> Result<(), StartErr> {
        if let (Some(pl), Some(sq)) = (ask.player, ask.seq) {
            let mut seqs = self.player_seq.lock().expect("player seq");
            let k = (ask.who.to_string(), pl.to_string());
            let prev = seqs.get(&k).map_or(0, |(sq, _)| *sq);
            if sq < prev {
                return Err(StartErr::Overtaken);
            }
            if sq == prev {
                return Ok(());
            }
            if seqs.len() >= PLAYERS_KEPT && !seqs.contains_key(&k) {
                let oldest = seqs.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone());
                if let Some(k) = oldest {
                    seqs.remove(&k);
                }
            }
            seqs.insert(k, (sq, std::time::Instant::now()));
            drop(seqs);
            if !ask.ahead {
                let mut fetches = self.fetches.lock().expect("fetches");
                fetches.running.retain(|k, f| {
                    if k == ask.key || f.place.who != ask.who || f.place.track == ask.track {
                        return true;
                    }
                    let only_its = f.left_by(pl);
                    if only_its || f.alone_for() >= ALONE_FOR {
                        f.give_up();
                    }
                    !only_its
                });
            }
        }
        Ok(())
    }

    /// Whether a newer choice of `ask`'s player was heard since [`Self::prepare`]. Looked at under the
    /// lock of the fetches, so a fetch is either started before the newer choice ends them, or not.
    fn overtaken(&self, ask: &Ask<'_>) -> bool {
        let (Some(pl), Some(sq)) = (ask.player, ask.seq) else {
            return false;
        };
        let seqs = self.player_seq.lock().expect("player seq");
        seqs.get(&(ask.who.to_string(), pl.to_string()))
            .is_some_and(|(newest, _)| sq < *newest)
    }

    /// The fetch of `ask.key` under way, or a new one started once it has a place: `start` runs on
    /// a blocking thread, pushes the track into the fetch it gets and answers how it ended; `keep`
    /// gets the whole track and its media type when it ended well (before any ask hears it ended,
    /// so the next ask finds it kept). The fetch is forgotten once it has ended and its answers
    /// are sent.
    pub(crate) async fn join_or_start(
        &self,
        ask: Ask<'_>,
        start: impl FnOnce(&Fetch) -> Result<(), String> + Send + 'static,
        keep: impl FnOnce(bytes::Bytes, String) + Send + 'static,
    ) -> Result<(Arc<Fetch>, tokio::sync::watch::Receiver<Progress>), StartErr> {
        self.prepare(&ask)?;
        let (mut run, mut wait) = (Some((start, keep)), Wait::default());
        within(|| {
            let mut fetches = self.fetches.lock().expect("fetches");
            if self.overtaken(&ask) {
                return Some(Err(StartErr::Overtaken));
            }
            let running = fetches.running.get(ask.key).filter(|f| !f.given_up()).cloned();
            if let Some(f) = running.or_else(|| fetches.ended.get(ask.key)?.upgrade()) {
                let rx = f.progress.subscribe();
                *f.alone.lock().expect("fetch alone") = None;
                f.heard_by(ask.player);
                return Some(Ok((f, rx)));
            }
            let Some(place) = self.take(&ask, false) else {
                self.make_room(&fetches, &ask, &mut wait);
                return None;
            };
            let (start, keep) = run.take()?;
            Some(Ok(self.begin(&mut fetches, &ask, place, start, keep)))
        })
        .await?
    }

    fn begin(
        &self,
        fetches: &mut Fetches,
        ask: &Ask<'_>,
        place: Arc<Place>,
        start: impl FnOnce(&Fetch) -> Result<(), String> + Send + 'static,
        keep: impl FnOnce(bytes::Bytes, String) + Send + 'static,
    ) -> (Arc<Fetch>, tokio::sync::watch::Receiver<Progress>) {
        let (tx, rx) = tokio::sync::watch::channel(Progress::Running(0));
        let ahead = ask.ahead;
        let wrong = self.wrong_total.clone();
        let off = wrong.lock().expect("wrong totals").iter().any(|k| k == ask.key);
        let f = Arc::new_cyclic(|me| Fetch {
            bytes: Mutex::new((Vec::new(), None)),
            progress: tx,
            mime: Mutex::new(ask.mime.to_string()),
            cancel: Default::default(),
            alone: Default::default(),
            since: std::time::Instant::now(),
            place,
            probe_hold: Mutex::new(None),
            total: Mutex::new(None),
            finding: Mutex::new(Finding {
                off,
                ..Default::default()
            }),
            found: Default::default(),
            wrong_total: Default::default(),
            me: me.clone(),
            ahead,
            players: Mutex::new([ask.player.map(str::to_string)].into()),
        });
        fetches.running.insert(ask.key.to_string(), f.clone());
        // Nobody waiting for it (the asks went away) for UNWANTED_FOR: a wait for the account's turn
        // to download ends, and the fetch stops at its next chunk
        let (watched, all) = (Arc::downgrade(&f), self.fetches.clone());
        tokio::spawn(async move {
            while let Some(f) = watched.upgrade() {
                if !matches!(*f.progress.borrow(), Progress::Running(_)) {
                    return;
                }
                if f.alone_for() >= UNWANTED_FOR {
                    // (nobody joins it between this look and its end)
                    let _all = all.lock().expect("fetches");
                    if f.progress.receiver_count() == 0 {
                        f.give_up();
                        return;
                    }
                }
                drop(f);
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
        });
        let (f2, key2, all) = (f.clone(), ask.key.to_string(), self.fetches.clone());
        tokio::task::spawn_blocking(move || {
            // A song started by hand waits at most the gate's urgent wait for another download of the
            // account; the app player's next song (`ahead`) as long as that one takes. Either ends
            // once nobody waits for it. (One that panics ends as failed: its place goes back too)
            let end = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                pm_sources::readahead::with_context(Some(f2.cancel.clone()), ahead, || start(&f2))?;
                let whole = f2.finish().ok_or(WRONG_TOTAL)?;
                // (given up: there may be a newer fetch of the track, which keeps its own)
                if !f2.given_up() {
                    keep(whole, f2.mime());
                }
                Ok(())
            }))
            .unwrap_or_else(|_| {
                pm_sources::readahead::with_context(None, false, || ());
                Err("the fetch broke off".into())
            });
            if f2.wrong_total.load(std::sync::atomic::Ordering::SeqCst) && !f2.given_up() {
                tracing::warn!("a song was not as long as was said: its answers end as broken off");
                let mut wrong = wrong.lock().expect("wrong totals");
                if !wrong.contains(&key2) {
                    wrong.push_back(key2.clone());
                }
                if wrong.len() > WRONG_KEPT {
                    wrong.pop_front();
                }
            }
            // Off the map with its end said: an ask from now on reads the whole track, from the
            // stream cache or from what is still being sent
            let mut all = all.lock().expect("fetches");
            if all.running.get(&key2).is_some_and(|f| Arc::ptr_eq(f, &f2)) {
                all.running.remove(&key2);
                all.ended.retain(|_, f| f.strong_count() > 0);
                if end.is_ok() {
                    all.ended.insert(key2, Arc::downgrade(&f2));
                }
            }
            f2.progress.send_replace(match end {
                Ok(()) => Progress::Done,
                Err(e) => Progress::Failed(e),
            });
        });
        (f, rx)
    }

    /// The track of `ask` kept whole, to answer with, and its media type (`find` looks it up;
    /// none: not kept). It takes a place, or shares the one the track has.
    pub(crate) async fn kept(
        &self,
        ask: Ask<'_>,
        find: impl Fn() -> Option<(bytes::Bytes, String)>,
    ) -> Result<Option<(bytes::Bytes, String)>, StartErr> {
        self.prepare(&ask)?;
        let mut wait = Wait::default();
        within(|| {
            let fetches = self.fetches.lock().expect("fetches");
            if self.overtaken(&ask) {
                return Some(Err(StartErr::Overtaken));
            }
            // (looked up again at each try: an ask that waits holds none of it)
            let Some((bytes, mime)) = find() else {
                return Some(Ok(None));
            };
            let Some(place) = self.take(&ask, true) else {
                self.make_room(&fetches, &ask, &mut wait);
                return None;
            };
            Some(Ok(Some((placed(bytes, place), mime))))
        })
        .await?
    }
}

/// The whole track and its media type once `f` has ended, however long it takes.
pub(crate) async fn whole(
    f: Arc<Fetch>,
    mut rx: tokio::sync::watch::Receiver<Progress>,
) -> Result<(bytes::Bytes, String), String> {
    loop {
        let p = rx.borrow_and_update().clone();
        match p {
            Progress::Done => {
                let b = f.whole().ok_or("the track went missing")?;
                let mime = f.mime();
                return Ok((placed(b, f), mime));
            }
            Progress::Failed(e) => return Err(e),
            Progress::Running(_) => {}
        }
        if rx.changed().await.is_err() {
            return Err("the fetch stopped".into());
        }
    }
}

/// What an ask gets: the whole track, or the answer to send now (as it comes, or an error).
pub(crate) enum Answer {
    /// The whole track and its media type.
    Whole(bytes::Bytes, String),
    Now(Response),
    Failed(String),
}

#[derive(Clone, Copy)]
enum RangeSpec {
    All,
    From(u64),
    Closed(u64, u64),
    WaitDone,
}

fn parse_range_spec(headers: &axum::http::HeaderMap) -> RangeSpec {
    let Some(raw) = headers.get(header::RANGE) else {
        return RangeSpec::All;
    };
    let Ok(s) = raw.to_str() else {
        return RangeSpec::WaitDone;
    };
    let Some(spec) = s.trim().strip_prefix("bytes=").map(str::trim) else {
        return RangeSpec::WaitDone;
    };
    if spec.contains(',') {
        return RangeSpec::WaitDone;
    }
    let Some((a, b)) = spec.split_once('-') else {
        return RangeSpec::WaitDone;
    };
    let Ok(from) = a.trim().parse::<u64>() else {
        return RangeSpec::WaitDone;
    };
    if b.trim().is_empty() {
        return RangeSpec::From(from);
    }
    match b.trim().parse::<u64>() {
        Ok(to) if from <= to => RangeSpec::Closed(from, to),
        _ => RangeSpec::WaitDone,
    }
}

/// Wait for `f`: with the track's length known, answer immediately once the requested bytes are
/// available (including `Range: bytes=0-1` probes and closed middle ranges with `206 Partial Content`);
/// when length is unknown, wait up to [`whole_within`] so fast tracks stay seekable, then answer
/// un-ranged or `bytes=0-` requests as bytes arrive while other ranges have the length looked for
/// ([`Fetch::offer_total`]) and wait for completion if it isn't found.
pub(crate) async fn answer(
    f: Arc<Fetch>,
    mut rx: tokio::sync::watch::Receiver<Progress>,
    headers: &axum::http::HeaderMap,
) -> Answer {
    let spec = parse_range_spec(headers);
    // (a play from the start needs none: it is answered as it comes)
    if matches!(spec, RangeSpec::Closed(..) | RangeSpec::From(1..)) {
        f.want_total();
    }
    let deadline = tokio::time::sleep(whole_within());
    tokio::pin!(deadline);
    // A track that never starts coming is said, not waited for
    let first = tokio::time::sleep(FIRST_WITHIN);
    tokio::pin!(first);
    loop {
        let p = rx.borrow_and_update().clone();
        match p {
            Progress::Running(0) if first.is_elapsed() && !f.ahead => {
                return Answer::Failed("the service did not start sending the track".into());
            }
            Progress::Done => match f.whole() {
                Some(b) => {
                    let total = b.len() as u64;
                    if matches!(
                        spec,
                        RangeSpec::From(start) | RangeSpec::Closed(start, _)
                            if total == 0 || start >= total
                    ) {
                        return Answer::Now(range_not_satisfiable(total));
                    }
                    let mime = f.mime();
                    return Answer::Whole(placed(b, f), mime);
                }
                None => return Answer::Failed("the track went missing".into()),
            },
            Progress::Failed(e) => return Answer::Failed(e),
            Progress::Running(0) if matches!(spec, RangeSpec::From(_) | RangeSpec::Closed(_, _)) => {
                if let Some(total) = f.total() {
                    let start = match spec {
                        RangeSpec::From(s) | RangeSpec::Closed(s, _) => s,
                        _ => unreachable!(),
                    };
                    if f.past_end(start, total) {
                        return Answer::Now(range_not_satisfiable(total));
                    }
                }
            }
            Progress::Running(n) if n > 0 => {
                let n = n as u64;
                // (more bytes than its length: that is wrong, as the end will say)
                if let Some(total) = f.total().filter(|t| n <= *t) {
                    match spec {
                        RangeSpec::All => {
                            f.clear_probe_grace();
                            return Answer::Now(following(f, rx, 0, Some(total), false));
                        }
                        RangeSpec::From(start) => {
                            if f.past_end(start, total) {
                                return Answer::Now(range_not_satisfiable(total));
                            }
                            if n > start {
                                f.clear_probe_grace();
                                return Answer::Now(following(f, rx, start, Some(total), true));
                            }
                        }
                        RangeSpec::Closed(start, req_end) => {
                            if f.past_end(start, total) {
                                return Answer::Now(range_not_satisfiable(total));
                            }
                            let end = req_end.min(total - 1);
                            if end == total - 1 {
                                if n > start {
                                    f.clear_probe_grace();
                                    return Answer::Now(following(f, rx, start, Some(total), true));
                                }
                            } else if n > end {
                                return Answer::Now(partial_slice(&f, rx, start, end, total));
                            }
                        }
                        RangeSpec::WaitDone => {}
                    }
                } else if deadline.is_elapsed() && matches!(spec, RangeSpec::All | RangeSpec::From(0)) {
                    f.clear_probe_grace();
                    return Answer::Now(following(f, rx, 0, None, false));
                }
            }
            Progress::Running(_) => {}
        }
        tokio::select! {
            changed = rx.changed() => if changed.is_err() {
                return Answer::Failed("the fetch stopped".into());
            },
            _ = &mut deadline, if !deadline.is_elapsed() => {}
            _ = &mut first, if !first.is_elapsed() => {}
        }
    }
}

fn range_not_satisfiable(total: u64) -> Response {
    let mut r = Response::new(Body::empty());
    *r.status_mut() = axum::http::StatusCode::RANGE_NOT_SATISFIABLE;
    if let Ok(v) = axum::http::HeaderValue::from_str(&format!("bytes */{total}")) {
        r.headers_mut().insert(header::CONTENT_RANGE, v);
    }
    r
}

struct SliceHold {
    fetch: Arc<Fetch>,
    _rx: tokio::sync::watch::Receiver<Progress>,
}

impl Drop for SliceHold {
    fn drop(&mut self) {
        self.fetch.note_range_probe();
    }
}

fn partial_slice(
    f: &Arc<Fetch>,
    rx: tokio::sync::watch::Receiver<Progress>,
    start: u64,
    end: u64,
    total: u64,
) -> Response {
    let len = (end - start + 1) as usize;
    let bytes = placed(
        f.slice(start as usize, len),
        Arc::new(SliceHold {
            fetch: f.clone(),
            _rx: rx,
        }),
    );
    let mime = f.mime.lock().expect("fetch mime").clone();
    let mut r = Response::new(Body::from(bytes));
    *r.status_mut() = axum::http::StatusCode::PARTIAL_CONTENT;
    if let Ok(v) = axum::http::HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")) {
        r.headers_mut().insert(header::CONTENT_RANGE, v);
    }
    r.headers_mut()
        .insert(header::CONTENT_LENGTH, axum::http::HeaderValue::from(len));
    if let Ok(v) = axum::http::HeaderValue::from_str(&mime) {
        r.headers_mut().insert(header::CONTENT_TYPE, v);
    }
    r.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    r.headers_mut().insert(
        header::ACCEPT_RANGES,
        axum::http::HeaderValue::from_static("bytes"),
    );
    r
}

/// The track from byte `start` as it comes, to its end (or an error, so the player knows it broke
/// off rather than ended); with `total`, its length and range said as for a file. The last byte then
/// waits until the track is whole and as long as that: an answer of all the bytes it said is a
/// complete one to the player, whatever comes after.
fn following(
    f: Arc<Fetch>,
    rx: tokio::sync::watch::Receiver<Progress>,
    start: u64,
    total: Option<u64>,
    partial: bool,
) -> Response {
    let mime = f.mime.lock().expect("fetch mime").clone();
    let body = futures_util::stream::unfold(
        (f, rx, start as usize, false),
        move |(f, mut rx, at, ended)| async move {
            if ended {
                return None;
            }
            loop {
                let until = match total {
                    Some(t) if f.whole().is_none() => (t as usize).saturating_sub(1),
                    _ => usize::MAX,
                };
                let chunk = f.slice(at, until.saturating_sub(at).min(256 << 10));
                if !chunk.is_empty() {
                    let next = at + chunk.len();
                    let chunk = placed(chunk, f.clone());
                    return Some((Ok::<_, std::io::Error>(chunk), (f, rx, next, false)));
                }
                let p = rx.borrow_and_update().clone();
                match p {
                    // (a wrong length was said to others, not here: all the bytes are the track)
                    Progress::Failed(m) if total.is_some() || m != WRONG_TOTAL => {
                        return Some((Err(std::io::Error::other(m)), (f, rx, at, true)))
                    }
                    Progress::Done | Progress::Failed(_) => {
                        let rest = f.slice(at, usize::MAX);
                        return (!rest.is_empty())
                            .then(|| (Ok(placed(rest, f.clone())), (f.clone(), rx, at, true)));
                    }
                    Progress::Running(_) => {
                        if rx.changed().await.is_err() {
                            // Ended meanwhile: one more look at the bytes, then the progress
                            let rest = f.slice(at, usize::MAX);
                            return (!rest.is_empty())
                                .then(|| (Ok(placed(rest, f.clone())), (f.clone(), rx, at, true)));
                        }
                    }
                }
            }
        },
    );
    let mut r = Response::new(Body::from_stream(body));
    if let Some(total) = total {
        r.headers_mut().insert(
            header::CONTENT_LENGTH,
            axum::http::HeaderValue::from(total - start),
        );
        if partial {
            *r.status_mut() = axum::http::StatusCode::PARTIAL_CONTENT;
            if let Ok(v) = axum::http::HeaderValue::from_str(&format!("bytes {start}-{}/{total}", total - 1))
            {
                r.headers_mut().insert(header::CONTENT_RANGE, v);
            }
        }
    }
    if let Ok(v) = axum::http::HeaderValue::from_str(&mime) {
        r.headers_mut().insert(header::CONTENT_TYPE, v);
    }
    r.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    // Ranges are taken (answered once their bytes are there, or the whole track): a player that seeks, or starts where
    // the song was (moved here, restored), asks for one instead of playing on from 0:00
    r.headers_mut().insert(
        header::ACCEPT_RANGES,
        axum::http::HeaderValue::from_static("bytes"),
    );
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::OnceLock;

    /// An ask of `who`'s for `track`.
    fn ask<'a>(who: &'a str, track: &'a str) -> Ask<'a> {
        Ask {
            key: track,
            who,
            owner: who == "owner",
            track,
            mime: "audio/flac",
            ahead: false,
            player: None,
            seq: None,
        }
    }

    /// A fetch that takes `chunks` × 50 ms, counting how many times it was started.
    async fn slow(
        streams: &Streams,
        key: &str,
        chunks: usize,
        starts: Arc<AtomicUsize>,
    ) -> (Arc<Fetch>, tokio::sync::watch::Receiver<Progress>) {
        let kept = KEPT.get_or_init(Default::default).clone();
        let k2 = key.to_string();
        let started = streams.join_or_start(
            ask("t", key),
            move |f| {
                starts.fetch_add(1, Ordering::SeqCst);
                f.set_mime("audio/mp4");
                for i in 0..chunks {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    f.push(&[i as u8; 1000]);
                }
                Ok(())
            },
            move |b, mime| kept.lock().unwrap().push((k2, b.len(), mime)),
        );
        started.await.unwrap()
    }

    /// What `keep` got: key, bytes, media type.
    static KEPT: OnceLock<Kept> = OnceLock::new();
    type Kept = Arc<Mutex<Vec<(String, usize, String)>>>;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_slow_track_is_answered_as_it_comes_before_it_is_whole() {
        let _whole = WholeWithinReset::set(150).await;
        let starts = Arc::new(AtomicUsize::new(0));
        let started = std::time::Instant::now();
        let streams = Streams::default();
        let (f, rx) = slow(&streams, "t/a-slow-track", 40, starts.clone()).await;
        // A second ask (the player asking again) joins the same fetch
        let (f2, rx2) = slow(&streams, "t/a-slow-track", 40, starts.clone()).await;
        let Answer::Now(r) = answer(f, rx, &axum::http::HeaderMap::new()).await else {
            panic!("not answered as it comes");
        };
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "waited for the whole track"
        );
        let body = r.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.len(), 40_000, "every byte, in order");
        assert!(body
            .chunks(1000)
            .enumerate()
            .all(|(i, c)| c.iter().all(|b| *b == i as u8)));
        // A range elsewhere waits for the whole track
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=1000-".parse().unwrap());
        assert!(
            matches!(answer(f2, rx2, &h).await, Answer::Whole(b, m) if b.len() == 40_000 && m == "audio/mp4")
        );
        // Kept with its own media type before anyone heard it ended
        let kept = KEPT.get().unwrap().lock().unwrap().clone();
        assert!(
            kept.contains(&("t/a-slow-track".to_string(), 40_000, "audio/mp4".to_string())),
            "{kept:?}"
        );
        assert_eq!(starts.load(Ordering::SeqCst), 1, "one fetch for both asks");
    }

    /// An ask of `who`'s player for `track`, its choice `seq`.
    fn by<'a>(track: &'a str, player: &'a str, seq: u64) -> Ask<'a> {
        Ask {
            player: Some(player),
            seq: Some(seq),
            ..ask("t", track)
        }
    }

    /// A fetch for `ask` that goes on until it is given up.
    async fn going(streams: &Streams, ask: Ask<'_>) -> (Arc<Fetch>, tokio::sync::watch::Receiver<Progress>) {
        let started = streams.join_or_start(
            ask,
            |f| {
                while f.push(&[1; 10]) {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err("given up".into())
            },
            |_, _| {},
        );
        started.await.unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn only_a_newer_choice_ends_a_players_other_fetches() {
        let streams = Streams::default();
        let (a, _rx) = going(&streams, by("a", "app", 3)).await;
        let (next, _rx2) = going(
            &streams,
            Ask {
                ahead: true,
                ..by("next", "app", 3)
            },
        )
        .await;
        // A seek in the song that plays, the same choice asked for again, an ask with no number
        streams.prepare(&by("a", "app", 3)).unwrap();
        let unsaid = Ask {
            seq: None,
            ..by("x", "app", 0)
        };
        streams.prepare(&unsaid).unwrap();
        streams.prepare(&ask("t", "x")).unwrap();
        assert!(!a.given_up() && !next.given_up());
        // A late ask of the choice before is refused
        assert!(matches!(
            streams.prepare(&by("old", "app", 2)),
            Err(StartErr::Overtaken)
        ));
        assert!(!a.given_up() && !next.given_up());
        // Another person's player of the same name has numbers of its own
        let other = Ask {
            who: "u",
            ..by("b", "app", 9)
        };
        streams.prepare(&other).unwrap();
        assert!(!a.given_up() && !next.given_up());
        streams.prepare(&by("b", "app", 4)).unwrap();
        assert!(a.given_up() && next.given_up());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_song_two_devices_play_goes_on_when_one_of_them_changes_songs() {
        let streams = Streams::default();
        let (f, rx) = going(&streams, by("both", "phone", 1)).await;
        let (_, rx2) = going(&streams, by("both", "laptop", 1)).await;
        streams.prepare(&by("b", "phone", 2)).unwrap();
        assert!(!f.given_up(), "the laptop still plays it");
        streams.prepare(&by("c", "laptop", 2)).unwrap();
        assert!(f.given_up(), "nobody does now");
        // One that gives no name counts as another too
        let (f, rx3) = going(&streams, by("named", "phone", 3)).await;
        let (_, rx4) = going(&streams, ask("t", "named")).await;
        streams.prepare(&by("d", "phone", 4)).unwrap();
        assert!(!f.given_up());
        // Between two asks of the other device (a seek there) nobody listens for a moment
        drop((rx, rx2, rx3, rx4));
        streams.prepare(&by("e", "phone", 5)).unwrap();
        assert!(!f.given_up(), "the other device only asks again");
        tokio::time::sleep(ALONE_FOR + std::time::Duration::from_millis(400)).await;
        streams.prepare(&by("g", "phone", 6)).unwrap();
        assert!(f.given_up(), "nobody waits for it any more");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_ask_overtaken_while_it_waits_for_a_place_starts_nothing() {
        let streams = Arc::new(Streams::default());
        let mut held = Vec::new();
        let mut n = 0;
        while let Some(place) = streams.take(&ask("t", &format!("full-{n}")), false) {
            held.push(place);
            n += 1;
            assert!(n < 1000, "the places end");
        }
        let started = Arc::new(AtomicUsize::new(0));
        let (s2, started2) = (streams.clone(), started.clone());
        let waiting = tokio::spawn(async move {
            let late = s2.join_or_start(
                by("late", "app", 1),
                move |_| {
                    started2.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                |_, _| {},
            );
            matches!(late.await, Err(StartErr::Overtaken))
        });
        // (the same for a track kept whole)
        let s3 = streams.clone();
        let kept = tokio::spawn(async move {
            let whole = || Some((bytes::Bytes::from_static(b"whole"), "audio/flac".to_string()));
            matches!(
                s3.kept(by("kept", "app", 1), whole).await,
                Err(StartErr::Overtaken)
            )
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        streams.prepare(&by("b", "app", 2)).unwrap();
        drop(held);
        assert!(waiting.await.unwrap(), "refused, though there is room now");
        assert!(kept.await.unwrap(), "and so is one of a kept track");
        assert_eq!(started.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_fast_track_is_answered_whole() {
        let _whole = WholeWithinReset::set(0).await;
        let starts = Arc::new(AtomicUsize::new(0));
        let (f, rx) = slow(&Streams::default(), "t/a-fast-track", 1, starts).await;
        assert!(
            matches!(answer(f, rx, &axum::http::HeaderMap::new()).await, Answer::Whole(b, _) if b.len() == 1000)
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_known_length_lets_the_player_seek_on_the_first_play() {
        let _whole = WholeWithinReset::set(150).await;
        let streams = Streams::default();
        let started = streams.join_or_start(
            ask("t", "t/known-length"),
            |f| {
                f.set_total(Some(40_000));
                for i in 0..40u8 {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    f.push(&[i; 1000]);
                }
                Ok(())
            },
            |_, _| {},
        );
        let (f, rx) = started.await.unwrap();
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=5000-".parse().unwrap());
        let Answer::Now(r) = answer(f, rx, &h).await else {
            panic!("not answered as it comes");
        };
        assert_eq!(r.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 5000-39999/40000");
        assert_eq!(r.headers()[header::CONTENT_LENGTH], "35000");
        let body = r.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.len(), 35_000);
        assert_eq!(body[0], 5, "from byte 5000");
    }

    /// With the length known, the first bytes are enough to answer (no wait for more), and a range
    /// to the track's end (`bytes=N-<last>`, as Safari asks) is taken as an open one.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_known_length_is_answered_at_its_first_bytes_and_a_range_to_the_end_too() {
        let streams = Streams::default();
        let fetch = |key: &'static str| {
            streams.join_or_start(
                ask("t", key),
                |f| {
                    f.set_total(Some(40_000));
                    for i in 0..40u8 {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        f.push(&[i; 1000]);
                    }
                    Ok(())
                },
                |_, _| {},
            )
        };
        // (4 s in all: longer than any wait for the whole track, the real 3 s or a test's)
        let started = std::time::Instant::now();
        let (f, rx) = fetch("t/known-first-bytes").await.unwrap();
        let Answer::Now(r) = answer(f, rx, &axum::http::HeaderMap::new()).await else {
            panic!("not answered as it comes");
        };
        assert!(
            started.elapsed() < std::time::Duration::from_millis(1500),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(r.headers()[header::CONTENT_LENGTH], "40000");
        let (f, rx) = fetch("t/known-range-to-end").await.unwrap();
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=1000-39999".parse().unwrap());
        let Answer::Now(r) = answer(f, rx, &h).await else {
            panic!("a range to the end not answered as it comes");
        };
        assert_eq!(r.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 1000-39999/40000");
        let body = r.into_body().collect().await.unwrap().to_bytes();
        assert_eq!((body.len(), body[0]), (39_000, 1));
    }

    /// Fetches held until `go`, each of 8 parts of `part` bytes, the first sent at once.
    struct Held {
        streams: Streams,
        starts: Arc<AtomicUsize>,
        go: Arc<std::sync::atomic::AtomicBool>,
        part: usize,
    }

    impl Drop for Held {
        fn drop(&mut self) {
            // (a test's end waits for its fetches)
            self.go();
        }
    }

    type Got = Result<(Arc<Fetch>, tokio::sync::watch::Receiver<Progress>), StartErr>;

    impl Held {
        /// [`Held::get`], and its first part is there.
        async fn begun(&self, who: &str, track: &str) -> Got {
            let (f, rx) = self.get(who, track).await?;
            let mut first = rx.clone();
            first.wait_for(|p| *p != Progress::Running(0)).await.unwrap();
            Ok((f, rx))
        }

        /// A fetch of `ask` that waits (for its account's turn, say) until it is given up, or `go`.
        async fn waits(&self, ask: Ask<'_>) -> Got {
            let go = self.go.clone();
            let start = move |f: &Fetch| {
                while !f.given_up() && !go.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err("given up".into())
            };
            self.streams.join_or_start(ask, start, |_, _| {}).await
        }

        fn new(part: usize) -> Self {
            Self {
                streams: Streams::default(),
                starts: Default::default(),
                go: Default::default(),
                part,
            }
        }

        async fn get(&self, who: &str, track: &str) -> Got {
            let (starts, go, part) = (self.starts.clone(), self.go.clone(), self.part);
            let start = move |f: &Fetch| {
                starts.fetch_add(1, Ordering::SeqCst);
                f.set_total(Some(8 * part as u64));
                f.push(&vec![0; part]);
                while !go.load(Ordering::SeqCst) {
                    if f.given_up() {
                        return Err("given up".into());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                for i in 1..8 {
                    f.push(&vec![i; part]);
                }
                Ok(())
            };
            self.streams
                .join_or_start(ask(who, track), start, |_, _| {})
                .await
        }

        fn go(&self) {
            self.go.store(true, Ordering::SeqCst);
        }

        fn taken(&self) -> usize {
            self.streams.places_taken()
        }

        /// The places taken come to `n`, soon.
        async fn comes_to(&self, n: usize) {
            for _ in 0..100 {
                if self.taken() == n {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            panic!("{} places taken, not {n}", self.taken());
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn each_person_and_the_node_have_their_places() {
        let h = Held::new(1000);
        let mut held = Vec::new();
        for n in 0..PLACES_EACH {
            held.push(h.begun("ann", &format!("ann/{n}")).await.unwrap());
        }
        assert!(h.get("ann", "ann/more").await.is_err());
        // A song under way is joined without a place of its own
        held.push(h.get("ann", "ann/0").await.unwrap());
        // Others still get theirs, until the node has no more
        for n in PLACES_EACH..PLACES {
            let who = format!("person {}", n / PLACES_EACH);
            held.push(h.begun(&who, &format!("{who}/{n}")).await.unwrap());
        }
        assert!(h.get("person 2", "person 2/more").await.is_err());
        assert_eq!(
            h.starts.load(Ordering::SeqCst),
            PLACES,
            "a refused ask starts nothing"
        );
        drop(held);
        h.comes_to(0).await;
        assert!(h.streams.taken.lock().unwrap().each.is_empty());
        assert!(h.streams.taken.lock().unwrap().tracks.is_empty());
    }

    /// With the node's places taken by a few people, someone with nothing open still gets one song,
    /// and the owner has more after those.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_full_node_has_room_for_a_first_song_and_for_the_owner() {
        let h = Held::new(1000);
        let mut held = Vec::new();
        let next = |who: &'static str, track: &'static str| Ask {
            ahead: true,
            ..ask(who, track)
        };
        for n in 0..PLACES {
            // (a next song asked for ahead finds three fewer, and has an extra place from here on)
            if n == PLACES - BY_HAND {
                let song = h.waits(next("new 0", "new 0/next")).await;
                drop(song.expect("someone's next song"));
            }
            let who = format!("person {}", n / PLACES_EACH);
            held.push(h.begun(&who, &format!("{who}/{n}")).await.unwrap());
        }
        assert!(h.waits(next("late", "late/next")).await.is_err());
        for n in 0..FOR_A_FIRST {
            let who = format!("new {n}");
            let song = h.begun(&who, &format!("{who}/1")).await;
            held.push(song.expect("someone's first song"));
        }
        let (second, late, one_more, ahead) = tokio::join!(
            h.get("new 0", "new 0/2"),
            h.get("late", "late/1"),
            h.get("person 2", "person 2/more"),
            h.waits(next("owner", "owner/next"))
        );
        assert!(second.is_err() && late.is_err() && one_more.is_err() && ahead.is_err());
        for n in 0..FOR_THE_OWNER {
            let song = h.begun("owner", &format!("owner/{n}")).await;
            held.push(song.expect("the owner's song"));
        }
        assert!(h.get("owner", "owner/more").await.is_err());
        assert_eq!(h.taken(), PLACES + FOR_A_FIRST + FOR_THE_OWNER);
        // Someone who stops a song can start another, although others have the extra places
        drop(held.remove(PLACES - 1));
        let song = h.begun("person 2", "person 2/another").await;
        held.push(song.expect("a song for the one stopped"));
        // So can someone whose first song has one of those, and who has a second since
        drop(held.remove(0));
        let song = h.begun("new 0", "new 0/2").await;
        held.push(song.expect("the place person 0 gave back"));
        drop(held.remove(PLACES - 2));
        let song = h.begun("new 0", "new 0/another").await;
        held.push(song.expect("a song for the first one"));
        assert_eq!(h.taken(), PLACES + FOR_A_FIRST + FOR_THE_OWNER);
        drop(held);
        h.comes_to(0).await;
        let taken = h.streams.taken.lock().unwrap();
        assert!(taken.each.is_empty() && taken.all.extra == 0);
    }

    /// A song given up just before the service starts sending it is said to be given up, never
    /// begun and then broken off; one of which something has come is not given up for its place.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_song_given_up_before_its_first_bytes_is_never_begun() {
        let h = Held::new(1000);
        let start = |f: &Fetch| {
            while !f.given_up() {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            f.set_total(Some(8000));
            let more = f.push(&[1; 1000]);
            // (long enough for the ask to see what was said)
            std::thread::sleep(std::time::Duration::from_millis(300));
            Err(format!("given up, more: {more}"))
        };
        let started = h.streams.join_or_start(ask("ann", "ann/song"), start, |_, _| {});
        let (f, rx) = started.await.unwrap();
        let f2 = f.clone();
        let asked = tokio::spawn(async move { answer(f2, rx, &axum::http::HeaderMap::new()).await });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(f.give_up_unsent());
        match asked.await.unwrap() {
            Answer::Failed(m) => assert_eq!(m, "given up, more: false"),
            _ => panic!("begun"),
        }
        assert!(f.slice(0, 1).is_empty());
        let (playing, _rx) = h.begun("ann", "ann/playing").await.unwrap();
        assert!(!playing.give_up_unsent() && !playing.given_up());
    }

    /// This song and the next on three devices, each changing to another song, and one paused
    /// since long before the others started: nothing is refused, and the paused one plays on to
    /// its end.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_paused_player_keeps_its_song_to_the_end() {
        use futures_util::StreamExt;
        let h = Held::new(1000);
        let (f, rx) = h.get("ann", "tab/this").await.unwrap();
        let Answer::Now(r) = answer(f, rx, &axum::http::HeaderMap::new()).await else {
            panic!("not answered as it comes");
        };
        let mut paused = r.into_body().into_data_stream();
        assert_eq!(paused.next().await.unwrap().unwrap().len(), 1000);
        let mut others = Vec::new();
        for track in [
            "tab/next",
            "phone/this",
            "phone/next",
            "laptop/this",
            "laptop/next",
            "phone/changed to",
            "laptop/changed to",
            "tab/changed to",
        ] {
            others.push(h.begun("ann", track).await.unwrap());
        }
        // Its fetch ends while it is paused, and more is asked for than there is room for
        h.go();
        assert!(h.get("ann", "tv/this").await.is_err());
        drop(others);
        let mut n = 1000;
        while let Some(part) = paused.next().await {
            n += part.unwrap().len();
        }
        assert_eq!(n, 8000);
        drop(paused);
        h.comes_to(0).await;
    }

    /// Someone skipping through songs: each skipped one makes room for the next.
    #[tokio::test(flavor = "multi_thread")]
    async fn skipping_through_songs_is_never_refused() {
        let h = Held::new(1000);
        for n in 0..2 * PLACES_EACH {
            let started = std::time::Instant::now();
            let song = h
                .get("ann", &format!("ann/{n}"))
                .await
                .expect("room after a skip");
            assert!(started.elapsed() < std::time::Duration::from_secs(2), "song {n}");
            drop(song);
        }
        h.go();
        h.comes_to(0).await;
    }

    /// The same in the app, whose asks for the songs gone past stay until they are answered: the
    /// last song wanted gets the place of the oldest still waiting. A next song asked for ahead
    /// of time ends none, and is not ended for one started by hand.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_last_song_wanted_goes_before_the_ones_gone_past() {
        let h = Held::new(1000);
        let playing = h.begun("ann", "ann/playing").await.unwrap();
        let next = |track: &'static str| Ask {
            ahead: true,
            ..ask("ann", track)
        };
        // Each ask waits for its answer, as a request does
        let asked = |(f, rx)| tokio::spawn(whole(f, rx));
        let ahead = asked(h.waits(next("ann/next")).await.unwrap());
        let mut songs = Vec::new();
        for n in 2..PLACES_EACH {
            let song = h.waits(ask("ann", &format!("ann/{n}"))).await;
            songs.push(asked(song.unwrap()));
        }
        assert!(h.waits(next("ann/another next")).await.is_err());
        assert!(songs.iter().all(|s| !s.is_finished()));
        for n in 0..3 {
            let song = h.waits(ask("ann", &format!("ann/wanted {n}"))).await;
            songs.push(asked(song.expect("the last one wanted")));
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        for (n, song) in songs.iter().enumerate() {
            assert_eq!(song.is_finished(), n < 3, "song {n}");
        }
        assert!(!playing.0.given_up() && !ahead.is_finished());
    }

    /// The next songs asked for ahead of time leave places for songs started by hand.
    #[tokio::test(flavor = "multi_thread")]
    async fn songs_asked_for_ahead_leave_room_for_ones_started_by_hand() {
        let h = Held::new(1000);
        let mut held = Vec::new();
        for n in 0..PLACES_EACH - BY_HAND {
            held.push(h.begun("ann", &format!("ann/{n}")).await.unwrap());
        }
        let next = Ask {
            ahead: true,
            ..ask("ann", "ann/next")
        };
        assert!(h.waits(next).await.is_err());
        for n in 0..BY_HAND {
            held.push(h.begun("ann", &format!("ann/by hand {n}")).await.unwrap());
        }
        assert!(h.get("ann", "ann/one more").await.is_err());
    }

    /// A player that seeks closes its answer and asks again: with every place taken, an ask that
    /// waits for one doesn't take its song's meanwhile.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_seek_keeps_its_place() {
        let h = Held::new(1000);
        let (song, rx) = h.begun("ann", "ann/song").await.unwrap();
        let mut held = Vec::new();
        for n in 1..PLACES_EACH {
            held.push(h.begun("ann", &format!("ann/{n}")).await.unwrap());
        }
        let seek = async {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            drop(rx);
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            h.get("ann", "ann/song").await.unwrap()
        };
        let (more, (again, _rx)) = tokio::join!(h.get("ann", "ann/more"), seek);
        assert!(more.is_err());
        assert!(Arc::ptr_eq(&song, &again));
        assert!(!again.given_up());
    }

    /// The last part of an answer sent as it comes keeps the place until it is let go, although
    /// the answer is over (its connection may still hold it).
    #[tokio::test(flavor = "multi_thread")]
    async fn the_last_part_of_an_answer_keeps_the_place() {
        let h = Held::new(1000);
        let (f, rx) = h.begun("ann", "ann/song").await.unwrap();
        let Answer::Now(r) = answer(f, rx, &Default::default()).await else {
            panic!("not answered as it comes");
        };
        h.go();
        let parts: Vec<_> = futures_util::StreamExt::collect(r.into_body().into_data_stream()).await;
        let last = parts.into_iter().last().unwrap().unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert_eq!(h.taken(), 1);
        drop(last);
        h.comes_to(0).await;
    }

    /// A song skipped and asked for again while its fetch is ending gets a new one, and the old
    /// one's end doesn't take the new one away.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_song_asked_for_again_never_joins_a_fetch_that_is_ending() {
        let h = Held::new(1000);
        let (old, rx) = h.get("ann", "ann/song").await.unwrap();
        drop(rx);
        let (hold, held) = std::sync::mpsc::channel::<()>();
        let slow = h
            .streams
            .join_or_start(
                ask("ann", "ann/slow"),
                move |_| {
                    let _ = held.recv();
                    Err("its end came late".into())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        for (f, key) in [(old, "ann/song"), (slow.0, "ann/slow")] {
            f.give_up();
            let (new, rx) = h.get("ann", key).await.unwrap();
            assert!(!Arc::ptr_eq(&f, &new), "{key}");
            if key == "ann/slow" {
                hold.send(()).unwrap();
                while matches!(*f.progress.borrow(), Progress::Running(_)) {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                let (again, _) = h.get("ann", key).await.unwrap();
                assert!(Arc::ptr_eq(&new, &again), "the new fetch is still there to join");
            }
            drop(rx);
        }
    }

    /// Asked for again while an answer of it is still open (a phone that changed networks): the
    /// same bytes, no other fetch and no other place, however often.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_song_still_being_sent_is_not_fetched_again() {
        let h = Held::new(1000);
        h.go();
        let (f, rx) = h.get("ann", "ann/song").await.unwrap();
        let (open, _) = whole(f, rx).await.unwrap();
        for _ in 0..2 * PLACES_EACH {
            let (f, rx) = h.get("ann", "ann/song").await.unwrap();
            let Answer::Whole(again, _) = answer(f, rx, &Default::default()).await else {
                panic!("not whole");
            };
            assert_eq!(again.as_ptr(), open.as_ptr());
        }
        assert_eq!((h.starts.load(Ordering::SeqCst), h.taken()), (1, 1));
        drop(open);
        h.comes_to(0).await;
        let _again = h.begun("ann", "ann/song").await.unwrap();
        assert_eq!(h.starts.load(Ordering::SeqCst), 2, "nothing of it is kept");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_fetch_that_panics_gives_its_place_back() {
        let streams = Streams::default();
        for _ in 0..=PLACES_EACH {
            let (f, rx) = streams
                .join_or_start(ask("ann", "ann/broken"), |_| panic!("a test's"), |_, _| {})
                .await
                .unwrap();
            assert!(whole(f, rx).await.is_err());
        }
    }

    /// Over a real connection: an answer whose client reads nothing keeps its place although the
    /// server has handed all of it to the connection, both when it comes and when it is whole;
    /// read to the end, or its client gone, it gives it back.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_answer_nobody_reads_keeps_its_place() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // (64 MiB: far more than the sockets hold)
        let h = Arc::new(Held::new(8 << 20));
        let h2 = h.clone();
        let app = axum::Router::new().route(
            "/{track}",
            axum::routing::get(move |axum::extract::Path(track): axum::extract::Path<String>| {
                let h = h2.clone();
                async move {
                    let (f, rx) = h.get("ann", &track).await.unwrap();
                    if track.starts_with("whole") {
                        let (b, mime) = whole(f, rx).await.unwrap();
                        return crate::ranged_response(&Default::default(), b, &mime);
                    }
                    match answer(f, rx, &Default::default()).await {
                        Answer::Now(r) => r,
                        _ => panic!("not answered as it comes"),
                    }
                }
            }),
        );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let open = |track: &'static str| async move {
            let mut c = tokio::net::TcpStream::connect(at).await.unwrap();
            let ask = format!("GET /{track} HTTP/1.1\r\nhost: t\r\nconnection: close\r\n\r\n");
            c.write_all(ask.as_bytes()).await.unwrap();
            let mut start = [0u8; 12];
            c.read_exact(&mut start).await.unwrap();
            assert_eq!(&start, b"HTTP/1.1 200");
            c
        };
        let coming = [open("now-1").await, open("now-2").await];
        h.go();
        let whole = [open("whole-1").await, open("whole-2").await];
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        assert_eq!(h.taken(), 4, "none is read yet");
        for (left, [mut read, gone]) in [(2, coming), (0, whole)] {
            drop(gone);
            let mut all = Vec::new();
            read.read_to_end(&mut all).await.unwrap();
            assert!(all.len() > 64 << 20, "{}", all.len());
            h.comes_to(left).await;
        }
    }

    /// Answers from a track the node kept share one place, and it is another's once they are gone.
    #[tokio::test(flavor = "multi_thread")]
    async fn answers_from_a_kept_track_share_one_place() {
        let h = Held::new(1000);
        let track = bytes::Bytes::from(vec![7u8; 5000]);
        let mut held = Vec::new();
        for n in 1..PLACES_EACH {
            held.push(h.begun("ann", &format!("ann/{n}")).await.unwrap());
        }
        let find = || Some((track.clone(), "audio/flac".to_string()));
        let (one, _) = h
            .streams
            .kept(ask("ann", "ann/kept"), find)
            .await
            .unwrap()
            .unwrap();
        let (two, _) = h
            .streams
            .kept(ask("ann", "ann/kept"), find)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(one.as_ptr(), track.as_ptr(), "not a copy");
        assert_eq!(h.taken(), PLACES_EACH);
        assert!(h.streams.kept(ask("ann", "ann/other"), find).await.is_err());
        assert!(h
            .streams
            .kept(ask("ann", "ann/not-kept"), || None)
            .await
            .unwrap()
            .is_none());
        drop(one);
        assert_eq!(h.taken(), PLACES_EACH, "a part of it still holds the place");
        let part = two.slice(10..20);
        drop(two);
        assert_eq!(h.taken(), PLACES_EACH);
        drop(part);
        assert_eq!(h.taken(), PLACES_EACH - 1);
        assert!(h.streams.kept(ask("ann", "ann/other"), find).await.is_ok());
    }

    struct Release(Arc<std::sync::atomic::AtomicBool>);

    impl Drop for Release {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    static WHOLE_WITHIN_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

    struct WholeWithinReset {
        prev: u64,
        _guard: tokio::sync::MutexGuard<'static, ()>,
    }

    impl WholeWithinReset {
        async fn set(ms: u64) -> Self {
            let guard = WHOLE_WITHIN_LOCK
                .get_or_init(|| tokio::sync::Mutex::new(()))
                .lock()
                .await;
            Self {
                prev: WHOLE_WITHIN_MS_FOR_TESTS.swap(ms, Ordering::Relaxed),
                _guard: guard,
            }
        }
    }

    impl Drop for WholeWithinReset {
        fn drop(&mut self) {
            WHOLE_WITHIN_MS_FOR_TESTS.store(self.prev, Ordering::Relaxed);
        }
    }

    async fn timed_answer(
        f: Arc<Fetch>,
        rx: tokio::sync::watch::Receiver<Progress>,
        headers: &axum::http::HeaderMap,
    ) -> Answer {
        tokio::time::timeout(std::time::Duration::from_secs(5), answer(f, rx, headers))
            .await
            .expect("answer timed out")
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn safari_probe_and_middle_ranges_answer_206_before_completion_on_known_length() {
        let streams = Streams::default();
        let starts = Arc::new(AtomicUsize::new(0));
        let go_mid = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release_mid = Release(go_mid.clone());
        let _release_tail = Release(go_tail.clone());
        let gm2 = go_mid.clone();
        let gt2 = go_tail.clone();
        let s2 = starts.clone();
        let (f, rx) = streams
            .join_or_start(
                ask("ann", "ann/safari-known"),
                move |f| {
                    s2.fetch_add(1, Ordering::SeqCst);
                    f.set_mime("audio/flac");
                    f.set_total(Some(20_000));
                    for i in 0..4u8 {
                        f.push(&[i; 1000]);
                    }
                    // Hold at 4000 bytes so bytes=3000-4999 must wait for byte 5000.
                    while !gm2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    for i in 4..8u8 {
                        f.push(&[i; 1000]);
                    }
                    // Hold at 8000 bytes (still well short of 20_000) to confirm 206 before Done.
                    while !gt2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    for i in 8..20u8 {
                        f.push(&[i; 1000]);
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        // 1) Probe Range: bytes=0-1 returns 206 immediately
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let Answer::Now(r_probe) = timed_answer(f.clone(), rx.clone(), &h).await else {
            panic!("probe 0-1 waited for completion");
        };
        assert_eq!(r_probe.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r_probe.headers()[header::CONTENT_RANGE], "bytes 0-1/20000");
        assert_eq!(r_probe.headers()[header::CONTENT_LENGTH], "2");
        let b_probe = r_probe.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&b_probe[..], &[0u8, 0u8]);

        // 2) Closed middle range bytes=3000-4999 waits while only 4000 bytes are in, then returns 206 once 5000 are in
        let (f2, rx2) = streams
            .join_or_start(
                ask("ann", "ann/safari-known"),
                |f| {
                    let _ = f;
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&f, &f2), "middle range joined same fetch");
        let mut h_mid = axum::http::HeaderMap::new();
        h_mid.insert(header::RANGE, "bytes=3000-4999".parse().unwrap());
        let mid_fut = answer(f2, rx2, &h_mid);
        tokio::pin!(mid_fut);
        tokio::select! {
            _ = &mut mid_fut => panic!("bytes=3000-4999 answered before byte 5000 arrived"),
            _ = tokio::time::sleep(std::time::Duration::from_millis(60)) => {}
        }
        go_mid.store(true, Ordering::SeqCst);
        let Answer::Now(r_mid) = tokio::time::timeout(std::time::Duration::from_secs(5), mid_fut)
            .await
            .expect("middle range 3000-4999 timed out")
        else {
            panic!("middle range 3000-4999 waited for completion");
        };
        assert_eq!(r_mid.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r_mid.headers()[header::CONTENT_RANGE], "bytes 3000-4999/20000");
        assert_eq!(r_mid.headers()[header::CONTENT_LENGTH], "2000");
        let b_mid = r_mid.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(b_mid.len(), 2000);
        assert!(b_mid[..1000].iter().all(|&b| b == 3));
        assert!(b_mid[1000..].iter().all(|&b| b == 4));
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        assert_eq!(streams.places_taken(), 1);
        go_tail.store(true, Ordering::SeqCst);
    }

    /// What a song is made of in the tests of found lengths: first bytes, then the rest at `go`.
    /// `finds` counts how often its length was looked for, `kept` how often it was kept.
    #[derive(Clone, Default)]
    struct Found {
        go: Arc<std::sync::atomic::AtomicBool>,
        finds: Arc<AtomicUsize>,
        kept: Arc<AtomicUsize>,
    }

    impl Found {
        /// 4000 bytes in all, 1000 of them at once; its length is found as `says`.
        async fn ask(&self, streams: &Streams, says: Option<u64>) -> Got {
            let (me, kept) = (self.clone(), self.kept.clone());
            let start = move |f: &Fetch| {
                let finds = me.finds.clone();
                f.offer_total(move || {
                    finds.fetch_add(1, Ordering::SeqCst);
                    says
                });
                f.push(&[0; 1000]);
                while !me.go.load(Ordering::SeqCst) {
                    if f.given_up() {
                        return Err("given up".into());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                for i in 1..4u8 {
                    if !f.push(&[i; 1000]) {
                        return Err("stopped".into());
                    }
                }
                Ok(())
            };
            let keep = move |_, _| {
                kept.fetch_add(1, Ordering::SeqCst);
            };
            streams.join_or_start(ask("ann", "ann/found"), start, keep).await
        }

        /// Its length has been looked for `n` times, soon.
        async fn looked_for(&self, n: usize) {
            let since = std::time::Instant::now();
            while self.finds.load(Ordering::SeqCst) < n {
                assert!(since.elapsed() < std::time::Duration::from_secs(20), "looked for");
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        }
    }

    fn range(r: &str) -> axum::http::HeaderMap {
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, r.parse().unwrap());
        h
    }

    /// Whatever is read of `r`'s body, and whether it broke off.
    async fn read_out(r: Response) -> (Vec<u8>, bool) {
        let (mut body, mut got) = (r.into_body(), Vec::new());
        while let Some(frame) = body.frame().await {
            match frame {
                Ok(f) => got.extend_from_slice(f.data_ref().unwrap()),
                Err(_) => return (got, true),
            }
        }
        (got, false)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_length_is_found_only_for_an_ask_that_needs_one() {
        let _whole = WholeWithinReset::set(60_000).await;
        let (streams, song) = (Streams::default(), Found::default());
        let _release = Release(song.go.clone());
        // Plays from the start don't have it looked for
        let (f, rx) = song.ask(&streams, Some(4000)).await.unwrap();
        for h in [axum::http::HeaderMap::new(), range("bytes=0-")] {
            let asked = answer(f.clone(), rx.clone(), &h);
            let waited = tokio::time::timeout(std::time::Duration::from_millis(200), asked).await;
            assert!(waited.is_err(), "no length: it waits as before");
        }
        assert_eq!(song.finds.load(Ordering::SeqCst), 0);
        // Safari's first one does, once however many ask, and it is answered while the rest is held
        for _ in 0..2 {
            let Answer::Now(r) = timed_answer(f.clone(), rx.clone(), &range("bytes=0-1")).await else {
                panic!("waited for the whole song");
            };
            assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 0-1/4000");
            assert_eq!(read_out(r).await, (vec![0, 0], false));
        }
        assert_eq!(song.finds.load(Ordering::SeqCst), 1);
        // The others hear it too, and the whole song comes with it
        let Answer::Now(r) = timed_answer(f.clone(), rx.clone(), &range("bytes=0-")).await else {
            panic!("not as it comes");
        };
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 0-3999/4000");
        song.go.store(true, Ordering::SeqCst);
        let (got, broke) = read_out(r).await;
        assert!(!broke && got.len() == 4000 && got[3999] == 3);
        assert_eq!(song.kept.load(Ordering::SeqCst), 1);
        assert!(streams.wrong_total.lock().unwrap().is_empty());
        // A seek needs it too
        let (streams, song) = (Streams::default(), Found::default());
        let _release = Release(song.go.clone());
        let (f, rx) = song.ask(&streams, Some(4000)).await.unwrap();
        let Answer::Now(r) = timed_answer(f, rx, &range("bytes=500-")).await else {
            panic!("waited for the whole song");
        };
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 500-3999/4000");
    }

    /// The length found was wrong, too long or too short: no answer that said it ends as a complete
    /// song, nothing is kept, and the next time none is looked for (it waits for the whole song).
    #[tokio::test(flavor = "multi_thread")]
    async fn a_song_not_as_long_as_was_said_ends_as_broken_off() {
        for says in [4001, 3999, 4500, 1000] {
            let (streams, song) = (Streams::default(), Found::default());
            let _release = Release(song.go.clone());
            let (f, rx) = song.ask(&streams, Some(says)).await.unwrap();
            let Answer::Now(first) = timed_answer(f.clone(), rx.clone(), &range("bytes=0-1")).await else {
                panic!("waited for the whole song");
            };
            assert_eq!(
                first.headers()[header::CONTENT_RANGE],
                format!("bytes 0-1/{says}")
            );
            let Answer::Now(r) = timed_answer(f.clone(), rx.clone(), &range("bytes=0-")).await else {
                panic!("not as it comes");
            };
            song.go.store(true, Ordering::SeqCst);
            let (got, broke) = tokio::time::timeout(std::time::Duration::from_secs(5), read_out(r))
                .await
                .expect("it ends");
            assert!(broke, "said {says}: broken off");
            assert!((got.len() as u64) < says, "said {says}: {} bytes sent", got.len());
            assert_eq!(song.kept.load(Ordering::SeqCst), 0, "said {says}: not kept");
            drop((first, f));
            // Asked for again: as a song whose length nobody knows
            song.go.store(false, Ordering::SeqCst);
            let (f, rx) = song.ask(&streams, Some(says)).await.unwrap();
            let asked = tokio::spawn(answer_owned(f, rx, "bytes=0-1"));
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            assert!(!asked.is_finished(), "said {says}: it waits for the whole song");
            song.go.store(true, Ordering::SeqCst);
            let Answer::Whole(b, _) = asked.await.unwrap() else {
                panic!("said {says}: not whole");
            };
            assert_eq!(b.len(), 4000);
            assert_eq!(song.finds.load(Ordering::SeqCst), 1, "said {says}");
            assert_eq!(song.kept.load(Ordering::SeqCst), 1);
        }
    }

    /// A player that was told no length (it began before one was found) gets the song to its end,
    /// also when the length found meanwhile for another one is wrong.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_play_without_a_length_is_not_broken_off_by_a_wrong_one() {
        let _whole = WholeWithinReset::set(20).await;
        let (streams, song) = (Streams::default(), Found::default());
        let _release = Release(song.go.clone());
        let (f, rx) = song.ask(&streams, Some(4001)).await.unwrap();
        let plain = timed_answer(f.clone(), rx.clone(), &axum::http::HeaderMap::new()).await;
        let Answer::Now(plain) = plain else {
            panic!("not as it comes");
        };
        assert!(!plain.headers().contains_key(header::CONTENT_LENGTH));
        let Answer::Now(told) = timed_answer(f, rx, &range("bytes=1-")).await else {
            panic!("waited for the whole song");
        };
        assert_eq!(told.headers()[header::CONTENT_RANGE], "bytes 1-4000/4001");
        song.go.store(true, Ordering::SeqCst);
        let (got, broke) = read_out(plain).await;
        assert_eq!((got.len(), broke), (4000, false));
        assert!(read_out(told).await.1, "that one breaks off");
    }

    /// An ask past the end of a found length isn't told so before the song is whole: that can't be
    /// taken back, and the length may be wrong.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_found_length_ends_no_ask_past_it_before_the_song_is_whole() {
        for (says, r) in [
            (1500, "bytes=2000-"),
            (1500, "bytes=2000-2100"),
            (4000, "bytes=5000-"),
        ] {
            let (streams, song) = (Streams::default(), Found::default());
            let _release = Release(song.go.clone());
            let (f, rx) = song.ask(&streams, Some(says)).await.unwrap();
            let asked = tokio::spawn(answer_owned(f.clone(), rx, r));
            let since = std::time::Instant::now();
            while f.total().is_none() {
                assert!(since.elapsed() < std::time::Duration::from_secs(20), "found");
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            assert!(!asked.is_finished(), "{says} {r}: not before the song is whole");
            song.go.store(true, Ordering::SeqCst);
            match asked.await.unwrap() {
                Answer::Failed(m) if says == 1500 => assert_eq!(m, WRONG_TOTAL),
                Answer::Now(r) if says == 4000 => {
                    assert_eq!(r.status(), axum::http::StatusCode::RANGE_NOT_SATISFIABLE);
                }
                _ => panic!("{says} {r}"),
            }
        }
    }

    /// A length found too late (more has come already) is said to nobody: the song is answered whole
    /// and kept, as one whose length nobody knows.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_length_shorter_than_what_has_come_is_not_said() {
        let (streams, song) = (Streams::default(), Found::default());
        let _release = Release(song.go.clone());
        let (f, mut rx) = song.ask(&streams, Some(999)).await.unwrap();
        rx.wait_for(|p| *p == Progress::Running(1000)).await.unwrap();
        let asked = tokio::spawn(answer_owned(f, rx, "bytes=0-1"));
        song.looked_for(1).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(!asked.is_finished(), "it waits for the whole song");
        song.go.store(true, Ordering::SeqCst);
        let Answer::Whole(b, _) = asked.await.unwrap() else {
            panic!("not whole");
        };
        assert_eq!((b.len(), song.kept.load(Ordering::SeqCst)), (4000, 1));
    }

    async fn answer_owned(
        f: Arc<Fetch>,
        rx: tokio::sync::watch::Receiver<Progress>,
        r: &'static str,
    ) -> Answer {
        timed_answer(f, rx, &range(r)).await
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn closed_slice_keeps_receiver_until_dropped_then_starts_probe_hold() {
        let streams = Streams::default();
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release = Release(go_tail.clone());
        let g2 = go_tail.clone();
        let (f, rx) = streams
            .join_or_start(
                ask("ann", "ann/slice-keeps-rx"),
                move |f| {
                    f.set_mime("audio/flac");
                    f.set_total(Some(20_000));
                    for i in 0..8u8 {
                        f.push(&[i; 1000]);
                    }
                    while !g2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    for i in 8..20u8 {
                        f.push(&[i; 1000]);
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        let mut h_mid = axum::http::HeaderMap::new();
        h_mid.insert(header::RANGE, "bytes=3000-4999".parse().unwrap());
        let Answer::Now(r_mid) = timed_answer(f.clone(), rx, &h_mid).await else {
            panic!("closed slice waited for completion");
        };
        // While the slice body has not been read/dropped, its receiver keeps the fetch alive
        // without relying on the post-drop probe hold.
        assert!(f.progress.receiver_count() > 0, "slice must hold its receiver");
        assert!(
            !f.in_probe_grace(),
            "probe hold must start only when the slice is dropped"
        );
        *f.alone.lock().expect("fetch alone") =
            Some(std::time::Instant::now() - std::time::Duration::from_secs(5));
        assert_eq!(f.alone_raw_for(), std::time::Duration::ZERO);
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        assert!(
            !f.given_up(),
            "fetch must stay alive while closed slice is unread"
        );

        drop(r_mid);
        assert_eq!(f.progress.receiver_count(), 0);
        assert!(
            f.in_probe_grace(),
            "dropping the closed slice must start probe grace"
        );
        let held_until = f
            .probe_hold
            .lock()
            .expect("probe_hold")
            .expect("probe_hold must be armed");
        let hold_remaining = held_until.saturating_duration_since(std::time::Instant::now());
        assert!(
            hold_remaining <= std::time::Duration::from_secs(3),
            "probe hold {:?} must not exceed 3 s",
            hold_remaining
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn unknown_length_closed_range_waits_for_completion_with_real_total() {
        let _whole = WholeWithinReset::set(80).await;
        let streams = Streams::default();
        let starts = Arc::new(AtomicUsize::new(0));
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release = Release(go_tail.clone());
        let s2 = starts.clone();
        let g2 = go_tail.clone();
        let (f, rx) = streams
            .join_or_start(
                ask("ann", "ann/safari-unknown"),
                move |f| {
                    s2.fetch_add(1, Ordering::SeqCst);
                    f.set_mime("audio/flac");
                    // Total stays None (e.g. segmented stream)
                    f.push(b"fLaC\x00\x00");
                    while !g2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    f.push(b"MORE_BYTES");
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        let mut h_probe = axum::http::HeaderMap::new();
        h_probe.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let mut probe_fut = Box::pin(answer(f.clone(), rx, &h_probe));
        tokio::select! {
            _ = &mut probe_fut => {
                panic!("unknown-length closed range must wait for the whole track instead of answering bytes 0-1/*");
            }
            _ = tokio::time::sleep(std::time::Duration::from_millis(160)) => {}
        }
        go_tail.store(true, Ordering::SeqCst);
        let Answer::Whole(whole, mime) = tokio::time::timeout(std::time::Duration::from_secs(5), probe_fut)
            .await
            .expect("unknown-length closed range timed out")
        else {
            panic!("unknown-length closed range must resolve to Answer::Whole on completion");
        };
        assert_eq!(
            (&whole[..], mime.as_str()),
            (&b"fLaC\x00\x00MORE_BYTES"[..], "audio/flac")
        );
        assert_eq!(starts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn probing_fetch_survives_unrelated_same_who_request_and_handles_out_of_range_416() {
        let streams = Streams::default();
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release = Release(go_tail.clone());
        let g2 = go_tail.clone();
        let (f, rx) = streams
            .join_or_start(
                Ask {
                    player: Some("safari"),
                    seq: Some(1),
                    ..ask("ann", "ann/probe-survives")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.set_total(Some(1000));
                    f.push(&[7u8; 500]);
                    while !g2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    f.push(&[8u8; 500]);
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let Answer::Now(r) = timed_answer(f.clone(), rx, &h).await else {
            panic!("probe failed");
        };
        assert_eq!(r.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        drop(r);

        // Even once alone exceeds ALONE_FOR, a newer choice from another player during the hold must not cancel f.
        *f.alone.lock().expect("fetch alone") =
            Some(std::time::Instant::now() - (ALONE_FOR + std::time::Duration::from_millis(200)));
        let other_bytes = bytes::Bytes::from_static(b"cached");
        let _ = streams
            .kept(
                Ask {
                    player: Some("other-device"),
                    seq: Some(1),
                    ..ask("ann", "ann/other-cached")
                },
                || Some((other_bytes.clone(), "audio/flac".into())),
            )
            .await
            .unwrap();
        assert!(!f.given_up(), "probing fetch must not be cancelled mid-gap");

        // Closed range ending at u64::MAX while the fetch is still running must stream 206 up to the real last byte.
        let mut h_max = axum::http::HeaderMap::new();
        h_max.insert(header::RANGE, "bytes=0-18446744073709551615".parse().unwrap());
        let Answer::Now(r_max) = timed_answer(f.clone(), f.progress.subscribe(), &h_max).await else {
            panic!("bytes=0-u64::MAX while running waited instead of returning 206");
        };
        assert_eq!(r_max.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r_max.headers()[header::CONTENT_RANGE], "bytes 0-999/1000");
        assert_eq!(r_max.headers()[header::CONTENT_LENGTH], "1000");
        go_tail.store(true, Ordering::SeqCst);
        let max_bytes = r_max.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(max_bytes.len(), 1000);

        // Wait for the fetch to finish so we exercise Progress::Done directly.
        let mut rx_wait = f.progress.subscribe();
        rx_wait.wait_for(|p| matches!(p, Progress::Done)).await.unwrap();

        // Out-of-range after completion returns 416 Range Not Satisfiable (not 200 OK).
        let (f_done, rx_done) = streams
            .join_or_start(ask("ann", "ann/probe-survives"), |_| Ok(()), |_, _| {})
            .await
            .unwrap();
        let mut h_bad = axum::http::HeaderMap::new();
        h_bad.insert(header::RANGE, "bytes=5000-".parse().unwrap());
        let Answer::Now(r_bad) = timed_answer(f_done.clone(), rx_done, &h_bad).await else {
            panic!("expected 416 Answer::Now");
        };
        assert_eq!(r_bad.status(), axum::http::StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(r_bad.headers()[header::CONTENT_RANGE], "bytes */1000");

        // Empty track (total == 0) returns 416 immediately on range request.
        let (f_empty, rx_empty) = streams
            .join_or_start(
                ask("ann", "ann/empty"),
                |f| {
                    f.set_total(Some(0));
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        let mut h0 = axum::http::HeaderMap::new();
        h0.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let Answer::Now(r_empty) = timed_answer(f_empty, rx_empty, &h0).await else {
            panic!("expected 416 for empty track");
        };
        assert_eq!(r_empty.status(), axum::http::StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(r_empty.headers()[header::CONTENT_RANGE], "bytes */0");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn safari_probe_hold_survives_past_unwanted_for_and_followup_joins() {
        let streams = Streams::default();
        let starts = Arc::new(AtomicUsize::new(0));
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release = Release(go_tail.clone());
        let s2 = starts.clone();
        let g2 = go_tail.clone();
        let (f, rx) = streams
            .join_or_start(
                Ask {
                    player: Some("safari"),
                    seq: Some(1),
                    ..ask("ann", "ann/probe-long-gap")
                },
                move |f| {
                    s2.fetch_add(1, Ordering::SeqCst);
                    f.set_mime("audio/flac");
                    f.set_total(Some(1000));
                    f.push(&[3u8; 400]);
                    while !g2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    f.push(&[4u8; 600]);
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        let mut h_probe = axum::http::HeaderMap::new();
        h_probe.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let Answer::Now(r_probe) = timed_answer(f.clone(), rx, &h_probe).await else {
            panic!("probe failed");
        };
        assert_eq!(r_probe.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        drop(r_probe);
        assert!(f.in_probe_grace());

        // Set `alone` well past UNWANTED_FOR (2s) while inside the probe hold; watcher must not give it up.
        *f.alone.lock().expect("fetch alone") =
            Some(std::time::Instant::now() - (UNWANTED_FOR + std::time::Duration::from_secs(1)));
        assert_eq!(f.alone_for(), std::time::Duration::ZERO);
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        assert!(
            !f.given_up(),
            "probe-held fetch must stay alive past UNWANTED_FOR"
        );
        let (f2, rx2) = streams
            .join_or_start(
                Ask {
                    player: Some("safari"),
                    seq: Some(1),
                    ..ask("ann", "ann/probe-long-gap")
                },
                |_| unreachable!("follow-up must join existing fetch"),
                |_, _| {},
            )
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&f, &f2));
        let mut h_full = axum::http::HeaderMap::new();
        h_full.insert(header::RANGE, "bytes=0-".parse().unwrap());
        let Answer::Now(r_full) = timed_answer(f2, rx2, &h_full).await else {
            panic!("follow-up range failed");
        };
        assert_eq!(r_full.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r_full.headers()[header::CONTENT_RANGE], "bytes 0-999/1000");
        assert!(!f.in_probe_grace(), "follow-up bytes=0- must clear probe hold");
        go_tail.store(true, Ordering::SeqCst);
        let body = r_full.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.len(), 1000);
        assert_eq!(starts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn safari_probe_hold_expires_and_releases_place() {
        let streams = Streams::default();
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release = Release(go_tail.clone());
        let g2 = go_tail.clone();
        let (f, rx) = streams
            .join_or_start(
                Ask {
                    player: Some("safari"),
                    seq: Some(1),
                    ..ask("ann", "ann/probe-expires")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.set_total(Some(1000));
                    f.push(&[3u8; 400]);
                    while !g2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        let mut h_probe = axum::http::HeaderMap::new();
        h_probe.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let Answer::Now(r_probe) = timed_answer(f.clone(), rx, &h_probe).await else {
            panic!("probe failed");
        };
        drop(r_probe);

        // Expire both the hold and `alone` past UNWANTED_FOR, then drop the test's strong ref.
        *f.alone.lock().expect("fetch alone") =
            Some(std::time::Instant::now() - (UNWANTED_FOR + std::time::Duration::from_secs(1)));
        *f.probe_hold.lock().expect("probe_hold") =
            Some(std::time::Instant::now() - std::time::Duration::from_millis(1));
        let weak = Arc::downgrade(&f);
        drop(f);

        let wait_start = std::time::Instant::now();
        while wait_start.elapsed() < std::time::Duration::from_secs(1) {
            if weak.upgrade().is_none_or(|f| f.given_up()) && streams.places_taken() == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(
            weak.upgrade().is_none_or(|f| f.given_up()),
            "expired probe hold must allow watcher to give up fetch"
        );
        assert_eq!(streams.places_taken(), 0, "expired probe hold must release place");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn safari_probe_hold_ended_by_same_player_newer_choice_but_keeps_other_devices_fetch() {
        let streams = Streams::default();
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release = Release(go_tail.clone());
        let g_a = go_tail.clone();
        let g_b = go_tail.clone();

        let (f_a, rx_a) = streams
            .join_or_start(
                Ask {
                    player: Some("iphone"),
                    seq: Some(1),
                    ..ask("ann", "ann/dev-a")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.set_total(Some(1000));
                    f.push(&[1u8; 200]);
                    while !g_a.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        let (f_b, _rx_b) = streams
            .join_or_start(
                Ask {
                    player: Some("ipad"),
                    seq: Some(1),
                    ..ask("ann", "ann/dev-b")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.set_total(Some(1000));
                    f.push(&[2u8; 200]);
                    while !g_b.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        // iphone probes song-a and closes response (now in 3s probe grace with 0 receivers).
        let mut h_probe = axum::http::HeaderMap::new();
        h_probe.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let Answer::Now(r_probe) = timed_answer(f_a.clone(), rx_a, &h_probe).await else {
            panic!("probe failed");
        };
        drop(r_probe);

        // Even past ALONE_FOR (500ms), ipad making a newer choice ends neither iphone's held fetch nor anything else iphone holds.
        *f_a.alone.lock().expect("fetch alone") =
            Some(std::time::Instant::now() - (ALONE_FOR + std::time::Duration::from_millis(200)));
        let g_b2 = go_tail.clone();
        let (_f_b2, _rx_b2) = streams
            .join_or_start(
                Ask {
                    player: Some("ipad"),
                    seq: Some(2),
                    ..ask("ann", "ann/dev-b2")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.push(&[3u8; 100]);
                    while !g_b2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        assert!(!f_a.given_up(), "another device must not end iphone's held fetch");
        assert!(f_b.given_up(), "ipad's own newer choice ended ipad's prior fetch");

        // iphone making a newer choice ends iphone's probe-held fetch at once without waiting 3s.
        let (_f_a2, _rx_a2) = streams
            .join_or_start(
                Ask {
                    player: Some("iphone"),
                    seq: Some(2),
                    ..ask("ann", "ann/dev-a2")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.push(&[4u8; 100]);
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        assert!(
            f_a.given_up(),
            "newer choice of same player must end held fetch at once"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn held_probe_fetch_does_not_cost_a_new_song_its_place() {
        let streams = Streams::default();
        let go_tail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _release = Release(go_tail.clone());
        let mut active_rxs = Vec::new();
        for i in 0..(PLACES_EACH - 1) {
            let key: &'static str = Box::leak(format!("ann/full-{i}").into_boxed_str());
            let player: &'static str = Box::leak(format!("holder-{i}").into_boxed_str());
            let g = go_tail.clone();
            let (_f, rx) = streams
                .join_or_start(
                    Ask {
                        player: Some(player),
                        seq: Some(1),
                        ..ask("ann", key)
                    },
                    move |f| {
                        f.set_mime("audio/flac");
                        f.push(&[1u8; 100]);
                        while !g.load(Ordering::SeqCst) && !f.given_up() {
                            std::thread::sleep(std::time::Duration::from_millis(10));
                        }
                        Ok(())
                    },
                    |_, _| {},
                )
                .await
                .unwrap();
            active_rxs.push(rx);
        }

        // Fill the last per-user place with a Safari probe-held fetch whose response is dropped.
        let g_p = go_tail.clone();
        let (f_probe, rx_probe) = streams
            .join_or_start(
                Ask {
                    player: Some("safari"),
                    seq: Some(1),
                    ..ask("ann", "ann/probe-slot")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.set_total(Some(1000));
                    f.push(&[5u8; 200]);
                    while !g_p.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        let probe_weak = Arc::downgrade(&f_probe);
        let mut h_probe = axum::http::HeaderMap::new();
        h_probe.insert(header::RANGE, "bytes=0-1".parse().unwrap());
        let Answer::Now(r_probe) = timed_answer(f_probe.clone(), rx_probe, &h_probe).await else {
            panic!("probe failed");
        };
        drop(f_probe);
        drop(r_probe);
        assert_eq!(streams.places_taken(), PLACES_EACH);

        // Even while still inside PROBE_GRACE (3s), a new song asking for a place reclaims the held probe fetch after ALONE_FOR (500ms).
        let wait_t = std::time::Instant::now();
        let (f_new, _rx_new) = streams
            .join_or_start(
                Ask {
                    player: Some("new-player"),
                    seq: Some(1),
                    ..ask("ann", "ann/new-song")
                },
                move |f| {
                    f.set_mime("audio/flac");
                    f.push(&[9u8; 100]);
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .expect("new song must get a place by reclaiming held probe fetch");
        assert!(
            wait_t.elapsed() < PROBE_GRACE / 2,
            "reclaiming held probe fetch must not stall for PROBE_GRACE ({:?})",
            wait_t.elapsed()
        );
        assert!(
            probe_weak.upgrade().is_none_or(|f| f.given_up()),
            "held probe fetch must yield its place when full"
        );
        assert!(!f_new.given_up());
        drop(active_rxs);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn player_preload_without_seq_does_not_end_current_and_is_ended_at_once_by_newer_choice() {
        let streams = Streams::default();
        let go_a = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let go_b = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _rel_a = Release(go_a.clone());
        let _rel_b = Release(go_b.clone());
        let ga2 = go_a.clone();
        let gb2 = go_b.clone();

        // 1) Active track "a" played by "web-1" with seq=1.
        let (fa, _rxa) = streams
            .join_or_start(
                Ask {
                    player: Some("web-1"),
                    seq: Some(1),
                    ..ask("ann", "ann/a")
                },
                move |f| {
                    f.set_total(Some(1000));
                    f.push(&[1u8; 500]);
                    while !ga2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    f.push(&[1u8; 500]);
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();

        // 2) Preload "b" by the same player WITHOUT a seq (ahead=true): must NOT end "a".
        let (fb, _rxb) = streams
            .join_or_start(
                Ask {
                    ahead: true,
                    player: Some("web-1"),
                    seq: None,
                    ..ask("ann", "ann/b")
                },
                move |f| {
                    f.set_total(Some(1000));
                    f.push(&[2u8; 500]);
                    while !gb2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    f.push(&[2u8; 500]);
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        assert!(!fa.given_up(), "preload without seq must not cancel active track");

        // 3) Track "b" starting naturally via webStreamUrl (seq=2) joins its preload instead of replacing it.
        let (fb_join, _rxj) = streams
            .join_or_start(
                Ask {
                    ahead: false,
                    player: Some("web-1"),
                    seq: Some(2),
                    ..ask("ann", "ann/b")
                },
                |_| unreachable!("live ask for b must join running preload"),
                |_, _| {},
            )
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&fb, &fb_join), "same key joins existing preload");
        assert!(!fb.given_up(), "joining preload keeps it alive");

        // 4) Preload "c" by "web-1" without seq, then a newer choice "d" (seq=3) from "web-1" ends "c" at once.
        let go_c = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _rel_c = Release(go_c.clone());
        let gc2 = go_c.clone();
        let (fc, _rxc) = streams
            .join_or_start(
                Ask {
                    ahead: true,
                    player: Some("web-1"),
                    seq: None,
                    ..ask("ann", "ann/c")
                },
                move |f| {
                    f.set_total(Some(1000));
                    f.push(&[3u8; 500]);
                    while !gc2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        let go_d = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _rel_d = Release(go_d.clone());
        let gd2 = go_d.clone();
        let (fd, _rxd) = streams
            .join_or_start(
                Ask {
                    ahead: false,
                    player: Some("web-1"),
                    seq: Some(3),
                    ..ask("ann", "ann/d")
                },
                move |f| {
                    f.set_total(Some(1000));
                    f.push(&[4u8; 500]);
                    while !gd2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        assert!(
            fc.given_up(),
            "newer choice of the same player must end its running preload at once"
        );
        assert!(!fd.given_up());

        // 5) TIDAL official preview key "{key}/official" shares track "{track}" with live "{key}": live ask must not end the preload.
        let go_e = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _rel_e = Release(go_e.clone());
        let ge2 = go_e.clone();
        let (fe, _rxe) = streams
            .join_or_start(
                Ask {
                    key: "ann/e/official",
                    track: "ann/e",
                    ahead: true,
                    player: Some("web-1"),
                    seq: None,
                    ..ask("ann", "ann/e/official")
                },
                move |f| {
                    f.set_total(Some(1000));
                    f.push(&[5u8; 500]);
                    while !ge2.load(Ordering::SeqCst) && !f.given_up() {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                },
                |_, _| {},
            )
            .await
            .unwrap();
        let _ = streams
            .kept(
                Ask {
                    key: "ann/e",
                    track: "ann/e",
                    ahead: false,
                    player: Some("web-1"),
                    seq: Some(4),
                    ..ask("ann", "ann/e")
                },
                || None,
            )
            .await;
        assert!(
            !fe.given_up(),
            "live ask for same track must not cancel running /official preload"
        );
    }
}
