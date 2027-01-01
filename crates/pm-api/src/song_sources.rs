//! Where else a song is: on the services the asking person uses, found by its ISRC, and on every
//! other service through the links kept for the song (`song_identity`). The song page waits a moment
//! for it, rows show what is known and have a few more looked up for the next time.
//!
//! What a service answers is kept by that service's own module, per person and account (`qobuz`) or
//! country (`tidal`): one person's answer never stands in for another's.

use crate::song_identity::{isrcs_of_recording, known_song_links, song_addresses};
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

fn service_of(url: &str) -> Option<&'static str> {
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
fn kept(s: &NodeState, uris: &[String]) -> Vec<Version> {
    let lib = s.library.lock().expect("library poisoned");
    let mut seen = HashSet::new();
    let mut out: Vec<Version> = uris
        .iter()
        .flat_map(|u| known_song_links(&lib, u))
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
    for u in &uris {
        if let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(u) {
            isrcs_of_recording(s, &mbid.to_string(), ISRCS_FOR).await;
        }
    }
    let isrcs = {
        let lib = s.library.lock().expect("library poisoned");
        let all: Vec<String> = uris.iter().flat_map(|u| song_addresses(&lib, u)).collect();
        let mut seen = HashSet::new();
        let mut isrcs = isrcs_in(&all);
        isrcs.retain(|i| seen.insert(i.clone()));
        isrcs
    };
    let own = link.and_then(service_of);
    let here = |svc: &str| own == Some(svc) || pg.versions.iter().any(|v| v.source == svc && !v.maybe);
    let ask: Vec<&str> = BY_ISRC
        .into_iter()
        .filter(|svc| !here(svc) && s.source_enabled(svc))
        .collect();
    let found = futures_util::future::join_all(ask.iter().map(|svc| on_service(s, svc, &isrcs))).await;
    pg.versions.extend(found.into_iter().flatten());
    for v in kept(s, &uris) {
        let same = |o: &Version| {
            o.url.trim_end_matches('/') == v.url.trim_end_matches('/')
                || (o.source == v.source && (v.maybe || BY_ISRC.contains(&v.source.as_str())))
        };
        if own != Some(v.source.as_str()) && !pg.versions.iter().any(same) {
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
        let isrcs = {
            let lib = s.library.lock().expect("library poisoned");
            isrcs_in(&song_addresses(&lib, &uri))
        };
        let mut more = kept(s, std::slice::from_ref(&uri));
        for i in isrcs.iter().take(ISRCS) {
            more.extend(crate::tidal::isrc_kept_versions(s, i).unwrap_or_default());
            more.extend(crate::qobuz::isrc_kept_versions(s, i).unwrap_or_default());
        }
        for v in more.into_iter().filter(|v| !v.maybe) {
            let same = |o: &Version| {
                o.url.trim_end_matches('/') == v.url.trim_end_matches('/')
                    || (o.source == v.source && BY_ISRC.contains(&v.source.as_str()))
            };
            if own != Some(v.source.as_str()) && s.source_enabled(&v.source) && !it.also_on.iter().any(same) {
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
        let first = {
            let lib = s.library.lock().expect("library poisoned");
            isrcs_in(&song_addresses(&lib, uri)).into_iter().next()
        };
        let Some(isrc) = first else { continue };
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
