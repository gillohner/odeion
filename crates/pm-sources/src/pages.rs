//! Item page ids, the same on the node and the phone: `mb-<mbid>`, `isrc-<ISRC>`, a streaming
//! service's own pages as `tidal-<id>` / `deezer-<id>` / `spotify-<id>` / `youtube-<id>`, and any
//! other link as `u-<base64url of the link>` (the web UI makes the same ids). What a share adds to a
//! service's link (`?si=…`, `&t=42s`, a user name) is never in an id.

use base64::Engine;

/// A page id for a link (mirrors the web UI): `mb-<mbid>` for MusicBrainz
/// recordings, artists and release groups, `isrc-<ISRC>`, else
/// `u-<base64url of the link>`.
pub fn page_id(url: &str) -> String {
    if let Ok(mb) = pm_model::MusicUri::parse(url) {
        match mb {
            pm_model::MusicUri::Recording { mbid }
            | pm_model::MusicUri::Artist { mbid }
            | pm_model::MusicUri::ReleaseGroup { mbid } => return format!("mb-{mbid}"),
            pm_model::MusicUri::Isrc { isrc } => return format!("isrc-{isrc}"),
            pm_model::MusicUri::Release { .. } | pm_model::MusicUri::Service(_) => {}
        }
    }
    let link = match service_item(url) {
        // (no readable ids: an id is made of the item's own link)
        Some(("qobuz", kind, id)) => crate::qobuz::page_url(kind, &id),
        Some(("youtube", _, id)) if host_of(url).as_deref() == Some("music.youtube.com") => {
            format!("https://music.youtube.com/watch?v={id}")
        }
        Some((svc, _, id)) => return format!("{svc}-{id}"),
        None => url.to_string(),
    };
    format!(
        "u-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(link)
    )
}

fn host_of(url: &str) -> Option<String> {
    url::Url::parse(url).ok()?.host_str().map(str::to_string)
}

/// What a streaming service's link names: `(service, kind, id)`, kind `track`, `album` or `artist`,
/// also with a share's extras (`?si=…`, `&t=42s`), as `youtu.be` or a page of Qobuz's store. A host
/// that only looks like the service's is none. The web UI's `svcLink` is the same rule; the tests of
/// both, of the node and of the phone read `tools/service-links.json`.
pub fn service_item(url: &str) -> Option<(&'static str, &'static str, String)> {
    let u = url::Url::parse(url).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let segs: Vec<&str> = u.path_segments()?.filter(|x| !x.is_empty()).collect();
    let host = u.host_str()?;
    let svc = match host {
        "tidal.com" | "listen.tidal.com" | "www.tidal.com" => "tidal",
        "www.deezer.com" | "deezer.com" => "deezer",
        "open.spotify.com" => "spotify",
        "open.qobuz.com" | "play.qobuz.com" | "www.qobuz.com" | "qobuz.com" => "qobuz",
        "www.youtube.com" | "youtube.com" | "m.youtube.com" | "music.youtube.com" | "youtu.be" => {
            let id = match segs.as_slice() {
                [id] if host == "youtu.be" => (*id).to_string(),
                ["watch"] if host != "youtu.be" => u.query_pairs().find(|(k, _)| k == "v")?.1.into_owned(),
                _ => return None,
            };
            let ok = id.len() == 11
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            return ok.then_some(("youtube", "track", id));
        }
        _ => return None,
    };
    let music = |k: &str| matches!(k, "track" | "album" | "artist");
    let store = matches!(host, "www.qobuz.com" | "qobuz.com");
    let (kind, id) = match segs.as_slice() {
        // Qobuz's store: the name before the id, a language before that or none; an artist is an
        // interpreter there
        ["interpreter", _, id] | [_, "interpreter", _, id] if store => ("artist", *id),
        [k, _, id] if store && music(k) => (*k, *id),
        [_, k, _, id] if store => (*k, *id),
        // Optional `browse/` (TIDAL) or a language (`en/`, Deezer) before `<kind>/<id>`
        [k, id] | [_, k, id] => (*k, *id),
        _ => return None,
    };
    let kind = match kind {
        "track" => "track",
        "album" => "album",
        "artist" => "artist",
        _ => return None,
    };
    let ok = match svc {
        "spotify" => id.len() == 22 && id.bytes().all(|b| b.is_ascii_alphanumeric()),
        // (an album's id has letters too; in the store, where a name stands before it, one without a
        // digit is taken for a word of the address)
        "qobuz" if kind == "album" => {
            id.len() <= 40
                && id.bytes().all(|b| b.is_ascii_alphanumeric())
                && !id.is_empty()
                && (!store || id.bytes().any(|b| b.is_ascii_digit()))
        }
        _ => !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()),
    };
    ok.then(|| (svc, kind, id.to_string()))
}

/// The link a page id names (`mb-`, `isrc-`, `tidal-`, `deezer-`, `spotify-`, `u-`); `kind`
/// picks the MusicBrainz entity for `mb-` and the service's kind for the others.
pub fn url_of_page(kind: &str, id: &str) -> Option<String> {
    if let Some(m) = id.strip_prefix("mb-") {
        pm_model::Mbid::parse(m).ok()?;
        let entity = match kind {
            "artist" => "artist",
            "album" => "release-group",
            _ => "recording",
        };
        return Some(format!("https://musicbrainz.org/{entity}/{m}"));
    }
    if let Some(i) = id.strip_prefix("isrc-") {
        pm_model::Isrc::parse(i).ok()?;
        return Some(format!("https://musicbrainz.org/isrc/{i}"));
    }
    let skind = match kind {
        "artist" => "artist",
        "album" => "album",
        _ => "track",
    };
    if let Some(v) = id.strip_prefix("youtube-") {
        let url = format!("https://www.youtube.com/watch?v={v}");
        return (page_id(&url) == id).then_some(url);
    }
    for (svc, base) in [
        ("tidal-", "https://tidal.com"),
        ("deezer-", "https://www.deezer.com"),
        ("spotify-", "https://open.spotify.com"),
    ] {
        if let Some(n) = id.strip_prefix(svc) {
            let url = format!("{base}/{skind}/{n}");
            // Only ids that map back to themselves (no paths or odd characters)
            return (page_id(&url) == id).then_some(url);
        }
    }
    let b = id.strip_prefix("u-")?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(b).ok()?;
    let u = String::from_utf8(bytes).ok()?;
    url::Url::parse(&u).ok().map(|_| u)
}

/// The service a URL belongs to, as people say it.
pub fn site_of(u: &str) -> Option<String> {
    let parsed = url::Url::parse(u).ok()?;
    if parsed.scheme() == "pubky" {
        return Some("Pubky".to_string());
    }
    let host = parsed.host_str()?.trim_start_matches("www.").to_string();
    Some(
        match host.as_str() {
            "tidal.com" | "listen.tidal.com" => "TIDAL",
            "qobuz.com" | "open.qobuz.com" | "play.qobuz.com" => "Qobuz",
            "open.spotify.com" => "Spotify",
            "deezer.com" => "Deezer",
            "music.apple.com" => "Apple Music",
            "musicbrainz.org" => "MusicBrainz",
            "youtube.com" | "music.youtube.com" | "m.youtube.com" | "youtu.be" => "YouTube",
            "bandcamp.com" => "Bandcamp",
            "jamendo.com" => "Jamendo",
            "archive.org" => "Internet Archive",
            "audius.co" => "Audius",
            "music.amazon.com" => "Amazon Music",
            h if h.ends_with(".bandcamp.com") => "Bandcamp",
            other => return Some(other.to_string()),
        }
        .to_string(),
    )
}

/// The service page of a queue URI (`tidal:track:1` → `https://tidal.com/track/1`).
pub fn page_of_queue_uri(uri: &str) -> Option<String> {
    if let Some((item_id, file)) = crate::archive::parse_track_uri(uri) {
        return Some(crate::archive::stream_url(
            crate::archive::DEFAULT_BASE,
            &item_id,
            &file,
        ));
    }
    let (svc, rest) = uri.split_once(':')?;
    let (kind, id) = rest.split_once(':')?;
    Some(match svc {
        "tidal" => format!("https://tidal.com/{kind}/{id}"),
        "qobuz" => format!("https://open.qobuz.com/{kind}/{id}"),
        "deezer" => format!("https://www.deezer.com/{kind}/{id}"),
        "spotify" => format!("https://open.spotify.com/{kind}/{id}"),
        "jamendo" => crate::jamendo::page_url(kind, id),
        "audius" if kind == "track" => {
            let crate::audius::ItemTarget::Permalink(u) = crate::audius::parse_stream_id(id).ok()? else {
                return None;
            };
            u
        }
        _ => return None,
    })
}

fn percent_decode_path(raw: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(raw.len());
    let b = raw.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hi = (b[i + 1] as char).to_digit(16)?;
            let lo = (b[i + 2] as char).to_digit(16)?;
            bytes.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            bytes.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(bytes).ok()
}

/// Parse an Internet Archive download URL (`https://archive.org/download/<item_id>/<file>`)
/// into `(item_id, decoded_file)`, rejecting traversal segments.
pub fn archive_download_link(url: &str) -> Option<(String, String)> {
    let u = url::Url::parse(url).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let host = u.host_str()?.trim_start_matches("www.");
    if host != "archive.org" {
        return None;
    }
    let rest = u.path().strip_prefix("/download/")?;
    let (id, raw_file) = rest.split_once('/')?;
    if !crate::archive::valid_id(id) || raw_file.is_empty() {
        return None;
    }
    let file = percent_decode_path(raw_file)?;
    if !crate::archive::valid_track_file(&file) {
        return None;
    }
    Some((id.to_string(), file))
}

/// Every streaming service URL recognized by both the node resolver and phone mode: the services in
/// [`service_item`] (except YouTube, which is only a player embed on the node unless enabled) plus
/// Internet Archive item links, Audius track permalinks, and Jamendo track/album/artist links.
pub fn service_link(url: &str) -> Option<(&'static str, &'static str, String)> {
    let u = url::Url::parse(url).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let host = u
        .host_str()?
        .trim_start_matches("www.")
        .trim_start_matches("listen.")
        .trim_start_matches("open.")
        .trim_start_matches("play.");
    let segs: Vec<&str> = u.path_segments()?.filter(|s| !s.is_empty()).collect();
    if host == "archive.org" {
        if let Some((id, file)) = archive_download_link(url) {
            return Some(("archive", "track", crate::archive::track_token(&id, &file)));
        }
        // An Internet Archive item, `archive.org/details/<identifier>`: a set of recordings, so
        // an album here; identifiers carry `-`, `_` and `.`
        let i = segs.iter().position(|s| *s == "details")?;
        let id = segs.get(i + 1)?.to_string();
        if !crate::archive::valid_id(&id) {
            return None;
        }
        return Some(("archive", "album", id));
    }
    if host == "audius.co" {
        // An Audius song, `audius.co/<handle>/<slug>` (a user's page has one segment, a playlist
        // or album three): resolved via `/v1/resolve`
        let ok = |x: &str| {
            !x.is_empty()
                && x.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        };
        let &[handle, slug] = segs.as_slice() else {
            return None;
        };
        const SITE: [&str; 9] = [
            "trending", "explore", "search", "feed", "library", "upload", "settings", "signup", "signin",
        ];
        const PROFILE: [&str; 7] = [
            "tracks",
            "reposts",
            "playlists",
            "albums",
            "collectibles",
            "followers",
            "following",
        ];
        if !ok(handle) || !ok(slug) || SITE.contains(&handle) || PROFILE.contains(&slug) {
            return None;
        }
        return Some(("audius", "track", format!("{handle}/{slug}")));
    }
    let service = match host {
        "tidal.com" => "tidal",
        "qobuz.com" => "qobuz",
        "deezer.com" => "deezer",
        "spotify.com" => "spotify",
        "jamendo.com" => "jamendo",
        _ => return None,
    };
    let (kind, id) = if service == "qobuz" {
        let (_, kind, id) = service_item(url)?;
        (kind, id)
    } else {
        let i = segs
            .iter()
            .position(|s| matches!(*s, "track" | "album" | "artist"))?;
        let kind = match segs[i] {
            "track" => "track",
            "album" => "album",
            _ => "artist",
        };
        (kind, segs.get(i + 1)?.to_string())
    };
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    Some((service, kind, id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_pages_get_readable_ids() {
        assert_eq!(page_id("https://tidal.com/browse/track/12345"), "tidal-12345");
        assert_eq!(page_id("https://tidal.com/track/12345"), "tidal-12345");
        assert_eq!(page_id("https://www.deezer.com/en/track/987"), "deezer-987");
        assert_eq!(
            page_id("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"),
            "spotify-4uLU6hMCjMI75M1A2tKUQC"
        );
        assert_eq!(
            page_of_queue_uri("qobuz:track:55").as_deref(),
            Some("https://open.qobuz.com/track/55")
        );
        assert_eq!(
            url_of_page("song", "tidal-12345").as_deref(),
            Some("https://tidal.com/track/12345")
        );
        assert_eq!(
            url_of_page("album", "deezer-55").as_deref(),
            Some("https://www.deezer.com/album/55")
        );
        assert_eq!(url_of_page("song", "tidal-1/../x"), None);
        assert_eq!(
            page_id("https://www.youtube.com/watch?v=bSnlKl_PoQU"),
            "youtube-bSnlKl_PoQU"
        );
        assert_eq!(
            url_of_page("song", "youtube-bSnlKl_PoQU").as_deref(),
            Some("https://www.youtube.com/watch?v=bSnlKl_PoQU")
        );
        // Anything else keeps the base64 id, and an id never carries more than itself
        assert!(page_id("https://example.org/track/1").starts_with("u-"));
        assert_eq!(
            page_id("https://musicbrainz.org/isrc/US-RC1-76-07839"),
            "isrc-USRC17607839"
        );
        assert_eq!(
            page_id("http://www.musicbrainz.org/recording/33333333-3333-4333-8333-333333333333"),
            "mb-33333333-3333-4333-8333-333333333333"
        );
        assert_eq!(url_of_page("song", "tidal-1?x=1"), None);
        assert_eq!(url_of_page("song", "youtube-bSnlKl_PoQU&t=1"), None);
        assert_eq!(
            page_of_queue_uri("tidal:track:12345").as_deref(),
            Some("https://tidal.com/track/12345")
        );
        assert_eq!(
            page_of_queue_uri("qobuz:track:551").as_deref(),
            Some("https://open.qobuz.com/track/551")
        );
        let post =
            "pubky://o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy/pub/social/v1/posts/0035WKVKQDHSM";
        assert_eq!(site_of(post).as_deref(), Some("Pubky"));
        let q = crate::archive::track_uri("gd1977-05-08.sbd", "set 1/track 01.flac");
        let page = page_of_queue_uri(&q).unwrap();
        assert_eq!(
            page,
            "https://archive.org/download/gd1977-05-08.sbd/set%201/track%2001.flac"
        );
        assert!(pm_model::MusicUri::parse(&page).is_ok());
        assert_eq!(
            service_link(&page),
            Some((
                "archive",
                "track",
                crate::archive::track_token("gd1977-05-08.sbd", "set 1/track 01.flac")
            ))
        );
        assert_eq!(
            archive_download_link("https://archive.org/download/id/%2e%2e/secret.mp3"),
            None
        );
        let aq = crate::audius::track_uri(&crate::audius::permalink_track_token(
            "techwipe/ambient-piano-interlude-353852",
        ));
        assert_eq!(
            page_of_queue_uri(&aq).as_deref(),
            Some("https://audius.co/techwipe/ambient-piano-interlude-353852")
        );
        assert_eq!(page_of_queue_uri("audius:track:W0NJ0"), None);
    }

    /// One table for the web UI, the node and the phone.
    #[test]
    fn a_shared_link_names_one_item_and_one_page() {
        let rows: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../tools/service-links.json")).unwrap();
        assert!(rows.len() > 20);
        for r in rows {
            let url = r["url"].as_str().unwrap();
            let Some(svc) = r["service"].as_str() else {
                assert_eq!(service_item(url), None, "{url}");
                continue;
            };
            let (s, k, n) = service_item(url).unwrap_or_else(|| panic!("{url} is not known"));
            assert_eq!(
                (s, k, n.as_str()),
                (svc, r["kind"].as_str().unwrap(), r["id"].as_str().unwrap()),
                "{url}"
            );
            let id = page_id(url);
            let page = r["page"].as_str().unwrap();
            assert_eq!(url_of_page(k, &id).as_deref(), Some(page), "{url}");
            assert_eq!(page_id(page), id, "{url}");
        }
    }
}
