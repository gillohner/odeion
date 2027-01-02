//! Where else a song is: on the services the asking person uses, found by its ISRC, and on every
//! other service through the links kept for the song (`song_identity`). The song page waits a moment
//! for it, rows show what is known and have a few more looked up for the next time.
//!
//! What a service answers is kept by that service's own module, per person and account (`qobuz`) or
//! country (`tidal`): one person's answer never stands in for another's.

use crate::song_identity::{isrcs_of_recording, known_song_links_for, song_addresses};
use crate::state::NodeState;
use crate::types::*;
use pm_model::MusicUri;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The services that find a song by its ISRC.
const BY_ISRC: [&str; 4] = ["tidal", "qobuz", "deezer", "spotify"];
/// How long a page waits for MusicBrainz to say a recording's ISRCs, and for each service.
const ISRCS_FOR: Duration = Duration::from_millis(1500);
const SERVICE_FOR: Duration = Duration::from_millis(2500);
/// How many of a recording's ISRCs are tried on a service.
const ISRCS: usize = 3;
/// A service that refused or didn't answer isn't asked for the same song again this long.
const AGAIN: Duration = Duration::from_secs(600);
/// How many lookups a list that is shown makes, for the next time it is opened.
const ROWS: usize = 6;

fn refused() -> &'static Mutex<HashMap<String, Instant>> {
    static REFUSED: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    REFUSED.get_or_init(Default::default)
}

/// One service's songs with one of `isrcs`, as the asking person gets them.
async fn on_service(s: &NodeState, svc: &str, isrcs: &[String]) -> Option<Version> {
    for isrc in isrcs.iter().take(ISRCS) {
        let key = format!("{}|{svc}|{isrc}", crate::accounts::asking().tag());
        {
            let mut r = refused().lock().unwrap_or_else(|e| e.into_inner());
            r.retain(|_, at| at.elapsed() < AGAIN);
            if r.contains_key(&key) {
                continue;
            }
        }
        let asked = async {
            match svc {
                "tidal" => crate::tidal::isrc_versions(s, isrc).await,
                "qobuz" => crate::qobuz::isrc_versions(s, isrc).await,
                "deezer" => crate::deezer::isrc_versions(s, isrc).await,
                _ => crate::spotify::isrc_versions(s, isrc).await,
            }
        };
        match tokio::time::timeout(SERVICE_FOR, asked).await {
            Ok(Ok(found)) => {
                if let Some(v) = found.into_iter().next() {
                    return Some(Version {
                        from: Some(svc.into()),
                        ..v
                    });
                }
            }
            _ => {
                refused()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(key, Instant::now());
                return None;
            }
        }
    }
    None
}

fn isrcs_in(addresses: &[String]) -> Vec<String> {
    addresses
        .iter()
        .filter_map(|a| a.strip_prefix("https://musicbrainz.org/isrc/"))
        .map(str::to_string)
        .collect()
}

pub(crate) fn service_of(url: &str) -> Option<&'static str> {
    pm_sources::pages::service_item(url).map(|(svc, _, _)| svc)
}

/// Whether a row is a song: described as one, or a song's MusicBrainz address nobody described yet.
fn is_song(it: &DiscoverItem) -> bool {
    let uri = it.page.as_deref().unwrap_or(&it.uri);
    it.kind == "track"
        || matches!(
            MusicUri::parse(uri),
            Ok(MusicUri::Recording { .. } | MusicUri::Isrc { .. })
        )
}

/// The links kept for a song as page sources, the probable ones marked.
fn kept(s: &NodeState, uris: &[String], expected_recording: Option<&str>) -> Vec<Version> {
    let lib = s.library.lock().expect("library poisoned");
    let mut seen = HashSet::new();
    let mut out: Vec<Version> = uris
        .iter()
        .flat_map(|u| known_song_links_for(&lib, u, expected_recording))
        .filter(|l| seen.insert(l.url.clone()))
        .map(|l| Version {
            source: service_of(&l.url)
                .map(str::to_string)
                .unwrap_or_else(|| l.site.to_lowercase().replace(' ', "-")),
            label: l.site,
            uri: crate::discover::playable_uri(&l.url).filter(|_| !l.maybe),
            url: l.url,
            maybe: l.maybe,
            from: Some(l.from),
            ..Default::default()
        })
        .collect();
    out.sort_by_key(|v| v.maybe);
    out
}

fn sure_isrcs_of(s: &NodeState, uris: &[String]) -> Vec<String> {
    let lib = s.library.lock().expect("library poisoned");
    let mut seen = HashSet::new();
    let mut isrcs: Vec<String> = uris
        .iter()
        .flat_map(|u| isrcs_in(&song_addresses(&lib, u)))
        .filter(|i| !crate::song_identity::is_multi_recording_isrc(&lib, i))
        .collect();
    isrcs.retain(|i| seen.insert(i.clone()));
    isrcs
}

fn already_present(existing: &[Version], v: &Version, match_maybe: bool) -> bool {
    existing.iter().any(|o| {
        o.url.trim_end_matches('/') == v.url.trim_end_matches('/')
            || (o.source == v.source
                && (!o.maybe || v.maybe)
                && ((match_maybe && v.maybe) || BY_ISRC.contains(&v.source.as_str())))
    })
}

/// Pinakes links for the song's unambiguous ISRCs when its recording card lacked them.
async fn pinakes_isrc(
    s: &Arc<NodeState>,
    isrcs: &[String],
    want_mbid: Option<&str>,
    has_other_card: bool,
) -> Vec<Version> {
    if s.discovery().is_none() || isrcs.is_empty() {
        return Vec::new();
    }
    let active: Mutex<Option<(String, u64)>> = Mutex::new(None);
    let work = async {
        let mut out = Vec::new();
        for (idx, isrc) in isrcs.iter().take(ISRCS).enumerate() {
            let multi = {
                let lib = s.library.lock().expect("library poisoned");
                crate::song_identity::is_multi_recording_isrc(&lib, isrc)
            };
            if multi {
                continue;
            }
            let isrc_uri = format!("https://musicbrainz.org/isrc/{isrc}");
            let start_epoch = s.pinakes_epoch();
            *active.lock().expect("active isrc") = Some((isrc_uri.clone(), start_epoch));
            let (card, epoch) = if idx == 0 && !has_other_card {
                crate::pinakes_reader::card_without_ingest(s, &isrc_uri).await
            } else {
                crate::pinakes_reader::card_by_uri_without_ingest(s, &isrc_uri).await
            };
            *active.lock().expect("active isrc") = None;
            let effective_want = want_mbid.map(str::to_string).or_else(|| {
                let lib = s.library.lock().expect("library poisoned");
                crate::song_identity::sure_recording(&lib, isrc)
            });
            match &card {
                crate::pinakes_reader::Card::Found(r) => {
                    if pm_pubky::song_identity::card_is_multi_recording(&r.card) {
                        s.pinakes_reader.ingest_once(s, &isrc_uri, &card, epoch);
                        continue;
                    }
                    if let Some(want) = effective_want.as_deref() {
                        if !crate::song_identity::resource_matches_recording(r, want) {
                            continue;
                        }
                    }
                    s.pinakes_reader.ingest_once(s, &isrc_uri, &card, epoch);
                    let mut rows = crate::discover::also_on_rows(r.also_on());
                    let probable = r.card.probable();
                    for mut v in crate::discover::also_on_rows(&probable) {
                        v.maybe = true;
                        v.uri = None;
                        rows.push(v);
                    }
                    for v in rows {
                        if !already_present(&out, &v, true) {
                            out.push(v);
                        }
                    }
                }
                crate::pinakes_reader::Card::Reading(Some(r))
                    if effective_want
                        .as_deref()
                        .is_none_or(|want| crate::song_identity::resource_matches_recording(r, want)) =>
                {
                    s.pinakes_reader.ingest_once(s, &isrc_uri, &card, epoch);
                }
                _ => {}
            }
        }
        out
    };
    match tokio::time::timeout(SERVICE_FOR, work).await {
        Ok(rows) => rows,
        Err(_) => {
            if let Some((uri, epoch)) = active.lock().expect("active isrc").take() {
                s.pinakes_reader.note_by_uri_error(&uri, epoch, None);
            }
            Vec::new()
        }
    }
}

/// Adds to a song page's sources everywhere else the song is known to be. `song` is the song's
/// address (`pg.song_uri`), `link` the page's own service link.
pub(crate) async fn add_to_page(s: &Arc<NodeState>, pg: &mut ItemPage, link: Option<&str>) {
    let uris: Vec<String> = [link.map(str::to_string), pg.song_uri.clone()]
        .into_iter()
        .flatten()
        .collect();
    if uris.is_empty() {
        return;
    }
    let mut want_mbid = None;
    for u in &uris {
        if let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(u) {
            let m = mbid.to_string();
            isrcs_of_recording(s, &m, ISRCS_FOR).await;
            if want_mbid.is_none() {
                want_mbid = Some(m);
            }
        }
    }
    let isrcs = sure_isrcs_of(s, &uris);
    let own = link.and_then(service_of);
    let here = |svc: &str| own == Some(svc) || pg.versions.iter().any(|v| v.source == svc && !v.maybe);
    let ask: Vec<&str> = BY_ISRC
        .into_iter()
        .filter(|svc| !here(svc) && s.source_enabled(svc))
        .collect();
    let has_other_card = pg.versions.iter().any(|v| {
        v.source != "library" && v.source != "musicbrainz" && own != Some(v.source.as_str()) && !v.maybe
    });
    let (found, from_pinakes) = tokio::join!(
        futures_util::future::join_all(ask.iter().map(|svc| on_service(s, svc, &isrcs))),
        pinakes_isrc(s, &isrcs, want_mbid.as_deref(), has_other_card),
    );
    pg.versions.extend(found.into_iter().flatten());
    for v in from_pinakes
        .into_iter()
        .chain(kept(s, &uris, want_mbid.as_deref()))
    {
        if own != Some(v.source.as_str()) && !already_present(&pg.versions, &v, true) {
            pg.versions.push(v);
        }
    }
}

/// Adds to rows of songs where else each is surely known to be, asking nobody. Changes nothing of
/// what plays a row.
pub(crate) fn add_to_rows(s: &NodeState, rows: &mut [DiscoverItem]) {
    for it in rows.iter_mut().filter(|it| is_song(it)) {
        let uri = it.page.clone().unwrap_or_else(|| it.uri.clone());
        let own = service_of(&uri);
        let isrcs = sure_isrcs_of(s, std::slice::from_ref(&uri));
        let mut more = kept(s, std::slice::from_ref(&uri), None);
        for i in isrcs.iter().take(ISRCS) {
            more.extend(crate::tidal::isrc_kept_versions(s, i).unwrap_or_default());
            more.extend(crate::qobuz::isrc_kept_versions(s, i).unwrap_or_default());
        }
        for v in more.into_iter().filter(|v| !v.maybe) {
            if own != Some(v.source.as_str())
                && s.source_enabled(&v.source)
                && !already_present(&it.also_on, &v, false)
            {
                it.also_on.push(v);
            }
        }
    }
}

/// Looks up a few songs of a list someone is looking at on the person's other services, for the next
/// time it is opened. Only for a list that is shown: playing a collection asks the services in the
/// play order and stops at the first that has the song.
pub(crate) fn look_up_later(s: &Arc<NodeState>, rows: &[DiscoverItem]) {
    let mut ask: Vec<(&'static str, String)> = Vec::new();
    for it in rows.iter().filter(|it| is_song(it)) {
        let uri = it.page.as_deref().unwrap_or(&it.uri);
        let own = service_of(uri);
        let Some(isrc) = sure_isrcs_of(s, std::slice::from_ref(&uri.to_string()))
            .into_iter()
            .next()
        else {
            continue;
        };
        let asked = |svc: &str| match svc {
            "tidal" => crate::tidal::isrc_kept_versions(s, &isrc).is_some(),
            _ => crate::qobuz::isrc_kept_versions(s, &isrc).is_some(),
        };
        for svc in ["tidal", "qobuz"] {
            if own != Some(svc) && s.source_enabled(svc) && !asked(svc) && ask.len() < ROWS {
                ask.push((svc, isrc.clone()));
            }
        }
    }
    if ask.is_empty() {
        return;
    }
    let s = s.clone();
    crate::accounts::spawn_asking(async move {
        for (svc, isrc) in ask {
            on_service(&s, svc, std::slice::from_ref(&isrc)).await;
        }
    });
}
