//! A TIDAL or Qobuz song saved as a file the person keeps (the phone's songs, the node's library):
//! the stream the service sends for the person's own account, at the best quality it streams to
//! them, written whole, then tagged (title, artist, album, number, year, ISRC, front cover). Only
//! streams the service sends unencrypted: TIDAL's encrypted answers are refused where they are
//! read (`tidal::full::read_answer`), never decrypted. One download of an account at a time, as
//! a play (`readahead`).

use std::io::{Read, Write};
use std::path::Path;

/// The most one song may be (a long 24/192 FLAC is well under it).
pub const MAX_TRACK_BYTES: u64 = 2 << 30;
/// The most a cover picture may be.
pub const MAX_COVER_BYTES: usize = 10 << 20;

/// What a downloaded song is, for its tags and its file name.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Meta {
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub track_no: Option<u32>,
    pub year: Option<i32>,
    pub isrc: Option<String>,
    /// The cover picture's address (https).
    pub cover: Option<String>,
}

/// A name part with nothing a file system or a path could take another way: no separators, no
/// control or reserved characters, no leading dots, at most 80 characters.
pub fn safe_name(t: &str) -> String {
    let c: String = t
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .take(80)
        .collect();
    let c = c.trim().trim_start_matches('.').trim_end_matches('.').trim();
    if c.is_empty() {
        "Unknown".into()
    } else {
        c.to_string()
    }
}

/// `NN Title.ext` (with its number) or `Artist - Title.ext`.
pub fn file_name(meta: &Meta, ext: &str) -> String {
    let title = safe_name(&meta.title);
    match (meta.track_no, meta.artist.as_deref()) {
        (Some(n), _) => format!("{n:02} {title}.{ext}"),
        (None, Some(a)) => format!("{} - {title}.{ext}", safe_name(a)),
        (None, None) => format!("{title}.{ext}"),
    }
}

/// `Artist/Album` folders under a downloads folder, both made safe.
pub fn folder_of(meta: &Meta) -> std::path::PathBuf {
    let artist = safe_name(
        meta.album_artist
            .as_deref()
            .or(meta.artist.as_deref())
            .unwrap_or("Unknown"),
    );
    let album = safe_name(meta.album.as_deref().unwrap_or("Singles"));
    std::path::PathBuf::from(artist).join(album)
}

/// Write `reader` to the new file `dest` (never one that exists), at most [`MAX_TRACK_BYTES`],
/// asking `keep_on` before each chunk (a cancelled download stops) and telling `progress` the
/// bytes so far. A download that fails or stops leaves no file.
pub fn write_new(
    reader: &mut dyn Read,
    dest: &Path,
    keep_on: &dyn Fn() -> bool,
    progress: &dyn Fn(u64),
) -> Result<u64, String> {
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .map_err(|e| format!("the file can't be made: {e}"))?;
    let fail = |e: String| {
        let _ = std::fs::remove_file(dest);
        e
    };
    let mut buf = vec![0u8; 256 << 10];
    let mut n: u64 = 0;
    loop {
        if !keep_on() {
            return Err(fail("cancelled".into()));
        }
        let k = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(k) => k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(fail(e.to_string())),
        };
        n += k as u64;
        if n > MAX_TRACK_BYTES {
            return Err(fail("the song is bigger than a download may be".into()));
        }
        f.write_all(&buf[..k]).map_err(|e| fail(e.to_string()))?;
        progress(n);
    }
    if n == 0 {
        return Err(fail("the service sent nothing".into()));
    }
    f.sync_all().map_err(|e| fail(e.to_string()))?;
    Ok(n)
}

/// A cover picture (https only, at most [`MAX_COVER_BYTES`], within 10 s): its bytes and media
/// type. A cover that doesn't come leaves the song without one, never the download waiting.
pub fn fetch_cover_blocking(url: &str) -> Option<(Vec<u8>, String)> {
    static C: std::sync::OnceLock<Option<reqwest::blocking::Client>> = std::sync::OnceLock::new();
    let client = C
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(5))
                .timeout(std::time::Duration::from_secs(10))
                .build()
                .ok()
        })
        .as_ref()?;
    if !url.starts_with("https://") {
        return None;
    }
    let resp = client.get(url).send().ok()?.error_for_status().ok()?;
    let mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|m| m.starts_with("image/"))
        .unwrap_or("image/jpeg")
        .to_string();
    let mut out = Vec::new();
    resp.take(MAX_COVER_BYTES as u64 + 1).read_to_end(&mut out).ok()?;
    (out.len() <= MAX_COVER_BYTES && !out.is_empty()).then_some((out, mime))
}

/// Tag a FLAC file: Vorbis comments for `meta` and the front cover.
pub fn tag_flac(path: &Path, meta: &Meta, cover: Option<&(Vec<u8>, String)>) -> Result<(), String> {
    let mut tag =
        metaflac::Tag::read_from_path(path).map_err(|e| format!("the file's tags can't be read: {e}"))?;
    let mut set = |k: &str, v: Option<String>| {
        if let Some(v) = v.filter(|v| !v.is_empty()) {
            tag.set_vorbis(k, vec![v]);
        }
    };
    set("TITLE", Some(meta.title.clone()));
    set("ARTIST", meta.artist.clone());
    set("ALBUM", meta.album.clone());
    set("ALBUMARTIST", meta.album_artist.clone());
    set("TRACKNUMBER", meta.track_no.map(|n| n.to_string()));
    set("DATE", meta.year.map(|y| y.to_string()));
    set("ISRC", meta.isrc.clone());
    if let Some((data, mime)) = cover {
        tag.remove_picture_type(metaflac::block::PictureType::CoverFront);
        tag.add_picture(
            mime.clone(),
            metaflac::block::PictureType::CoverFront,
            data.clone(),
        );
    }
    tag.save()
        .map_err(|e| format!("the file's tags can't be written: {e}"))
}

/// Whether a file's name ends in `.flac` (the files tagged here).
pub fn is_flac(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("flac"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_never_leave_their_folder() {
        assert_eq!(safe_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_name("..."), "Unknown");
        assert_eq!(safe_name("AC/DC: Back\\in*Black?"), "AC_DC_ Back_in_Black_");
        assert_eq!(safe_name(&"x".repeat(300)).len(), 80);
        let m = Meta {
            title: "Says".into(),
            artist: Some("Nils Frahm".into()),
            album: Some("Spaces".into()),
            track_no: Some(3),
            ..Default::default()
        };
        assert_eq!(file_name(&m, "flac"), "03 Says.flac");
        assert_eq!(
            folder_of(&m),
            std::path::PathBuf::from("Nils Frahm").join("Spaces")
        );
        let evil = Meta {
            title: "../x".into(),
            artist: Some("../../root".into()),
            album: Some("/abs".into()),
            ..Default::default()
        };
        let p = folder_of(&evil).join(file_name(&evil, "flac"));
        assert!(
            p.components()
                .all(|c| matches!(c, std::path::Component::Normal(_))),
            "{p:?}"
        );
    }

    #[test]
    fn a_download_that_stops_leaves_no_file() {
        let dir = std::env::temp_dir().join(format!("pm-dl-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("a.flac");
        let _ = std::fs::remove_file(&dest);
        let mut src = std::io::repeat(1).take(1 << 20);
        let calls = std::cell::Cell::new(0);
        let r = write_new(
            &mut src,
            &dest,
            &|| {
                calls.set(calls.get() + 1);
                calls.get() < 3
            },
            &|_| {},
        );
        assert_eq!(r, Err("cancelled".into()));
        assert!(!dest.exists());
        // Whole: written; and never over a file that is there
        let mut src = std::io::repeat(1).take(1000);
        assert_eq!(write_new(&mut src, &dest, &|| true, &|_| {}), Ok(1000));
        let mut src = std::io::repeat(1).take(10);
        assert!(write_new(&mut src, &dest, &|| true, &|_| {}).is_err());
        assert_eq!(std::fs::metadata(&dest).unwrap().len(), 1000);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
