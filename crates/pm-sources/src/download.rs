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
    /// Which disc of the album (its track numbers start again on each).
    pub disc_no: Option<u32>,
    pub year: Option<i32>,
    pub isrc: Option<String>,
    /// The cover picture's address (https).
    pub cover: Option<String>,
}

/// The most bytes a name part keeps (file systems take 255; a name is two parts and a number).
const NAME_BYTES: usize = 100;

/// A name part with nothing a file system or a path could take another way: no separators, no
/// control or reserved characters, no leading or trailing dots, at most `NAME_BYTES` bytes (cut
/// at a character's boundary).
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
        .collect();
    let mut c = c.trim().trim_start_matches('.').to_string();
    if c.len() > NAME_BYTES {
        let mut end = NAME_BYTES;
        while !c.is_char_boundary(end) {
            end -= 1;
        }
        c.truncate(end);
    }
    let c = c.trim().trim_end_matches('.').trim();
    if c.is_empty() {
        "Unknown".into()
    } else {
        c.to_string()
    }
}

/// `NN Title.ext` (with its number) or `Artist - Title.ext`; `copy` > 1 adds ` (copy)` after the
/// title, which is cut first so the number always stays.
pub fn file_name(meta: &Meta, ext: &str) -> String {
    file_name_copy(meta, ext, 1)
}

pub fn file_name_copy(meta: &Meta, ext: &str, copy: u32) -> String {
    let mut title = safe_name(&meta.title);
    if copy > 1 {
        title = format!("{title} ({copy})");
    }
    match (meta.track_no, meta.artist.as_deref()) {
        // (a later disc's songs after the first's: `2-01 Title`)
        (Some(n), _) => match meta.disc_no.filter(|d| *d > 1) {
            Some(d) => format!("{d}-{n:02} {title}.{ext}"),
            None => format!("{n:02} {title}.{ext}"),
        },
        (None, Some(a)) => format!("{} - {title}.{ext}", safe_name(a)),
        (None, None) => format!("{title}.{ext}"),
    }
}

/// Keep the whole file `part` as a new file in `dir` named for `meta`, never over a file that is
/// there (` (2)`, ` (3)`… when one is): its final path.
pub fn keep_new(part: &Path, dir: &Path, meta: &Meta, ext: &str) -> Result<std::path::PathBuf, String> {
    for copy in 1..1000 {
        let dest = dir.join(file_name_copy(meta, ext, copy));
        // (a hard link is made only where nothing is: no file is ever replaced)
        match std::fs::hard_link(part, &dest) {
            Ok(()) => {
                let _ = std::fs::remove_file(part);
                return Ok(dest);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("the file can't be kept: {e}")),
        }
    }
    Err("too many songs of this name".into())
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
            // (never the error's own words: a signed file address can be in them)
            Err(e) => return Err(fail(format!("the download broke off ({:?})", e.kind()))),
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

/// A cover picture (https only, public addresses & guarded redirects, at most [`MAX_COVER_BYTES`],
/// within 10 s): its bytes and media type. A cover that doesn't come leaves the song without one,
/// never the download waiting.
pub fn fetch_cover_blocking(url: &str) -> Option<(Vec<u8>, String)> {
    fetch_cover_blocking_guarded(url, &crate::guarded::TestAllow::default())
}

/// [`fetch_cover_blocking`] with an explicit test origin allowlist (`&Phone::test_origins`).
pub fn fetch_cover_blocking_guarded(
    url: &str,
    allow: &crate::guarded::TestAllow,
) -> Option<(Vec<u8>, String)> {
    static PROD_CLIENT: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();
    let parsed = crate::guarded::parse_public_http_url(url, allow).ok()?;
    let client_owned;
    let client = if parsed.scheme() == "https" && crate::guarded::is_public_url(&parsed) {
        PROD_CLIENT.get_or_init(|| {
            crate::guarded::blocking_client(
                std::time::Duration::from_secs(10),
                crate::guarded::TestAllow::default(),
            )
        })
    } else {
        if !allow.has_origin(&parsed) {
            return None;
        }
        client_owned = crate::guarded::blocking_client(std::time::Duration::from_secs(10), allow.clone());
        &client_owned
    };
    let resp = client.get(parsed).send().ok()?.error_for_status().ok()?;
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

/// Where a FLAC file's metadata ends (after its last block), from its start.
fn flac_metadata_end(f: &mut std::fs::File) -> Result<u64, String> {
    use std::io::Seek;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    f.seek(std::io::SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut mark = [0u8; 4];
    f.read_exact(&mut mark).map_err(|e| e.to_string())?;
    if &mark != b"fLaC" {
        return Err("not a FLAC file".into());
    }
    let mut end = 4u64;
    loop {
        let mut h = [0u8; 4];
        f.read_exact(&mut h).map_err(|e| e.to_string())?;
        end += 4 + ((u64::from(h[1]) << 16) | (u64::from(h[2]) << 8) | u64::from(h[3]));
        if end > len {
            return Err("a metadata block runs past the end of the file".into());
        }
        if h[0] & 0x80 != 0 {
            return Ok(end);
        }
        f.seek(std::io::SeekFrom::Start(end)).map_err(|e| e.to_string())?;
    }
}

/// Tag a FLAC file: Vorbis comments for `meta` and the front cover. The new tags go in front of
/// the audio in a new file, the audio copied across as it is read (never all of a song in
/// memory); the new file takes the old one's place only when it is whole.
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
    set("DISCNUMBER", meta.disc_no.map(|n| n.to_string()));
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
    tag.remove_blocks(metaflac::BlockType::Padding);
    tag.push_block(metaflac::Block::Padding(8192));
    let mut head = Vec::new();
    tag.write_to(&mut head)
        .map_err(|e| format!("the file's tags can't be written: {e}"))?;
    let mut src = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let end = flac_metadata_end(&mut src)?;
    let tmp = path.with_extension("tagging");
    let made = (|| -> Result<(), String> {
        use std::io::Seek;
        let mut dst = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        dst.write_all(&head).map_err(|e| e.to_string())?;
        src.seek(std::io::SeekFrom::Start(end))
            .map_err(|e| e.to_string())?;
        std::io::copy(&mut src, &mut dst).map_err(|e| e.to_string())?;
        dst.sync_all().map_err(|e| e.to_string())?;
        drop(src);
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())
    })();
    if made.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    made.map_err(|e| format!("the file's tags can't be written: {e}"))
}

/// Tag an MP3 file (ID3v2.4): `meta` and the front cover.
pub fn tag_mp3(path: &Path, meta: &Meta, cover: Option<&(Vec<u8>, String)>) -> Result<(), String> {
    use id3::TagLike;
    let mut tag = id3::Tag::new();
    tag.set_title(meta.title.clone());
    if let Some(a) = &meta.artist {
        tag.set_artist(a.clone());
    }
    if let Some(a) = &meta.album {
        tag.set_album(a.clone());
    }
    if let Some(a) = &meta.album_artist {
        tag.set_album_artist(a.clone());
    }
    if let Some(n) = meta.track_no {
        tag.set_track(n);
    }
    if let Some(n) = meta.disc_no {
        tag.set_disc(n);
    }
    if let Some(y) = meta.year {
        tag.set_year(y);
    }
    if let Some((data, mime)) = cover {
        tag.add_frame(id3::frame::Picture {
            mime_type: mime.clone(),
            picture_type: id3::frame::PictureType::CoverFront,
            description: String::new(),
            data: data.clone(),
        });
    }
    tag.write_to_path(path, id3::Version::Id3v24)
        .map_err(|e| format!("the file's tags can't be written: {e}"))
}

/// Tag a downloaded song by its kind (FLAC, MP3); other kinds stay as the service sent them.
pub fn tag(path: &Path, ext: &str, meta: &Meta, cover: Option<&(Vec<u8>, String)>) -> Result<(), String> {
    match ext {
        "flac" => tag_flac(path, meta, cover),
        "mp3" => tag_mp3(path, meta, cover),
        _ => Ok(()),
    }
}

/// Whether a file's name ends in `.flac` (the files tagged here).
pub fn is_flac(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("flac"))
}

/// A Qobuz song's file for a download, in its account's turn (`gate`: `qobuz::gate_account`), as a
/// play's: the turn is taken before the file's address is asked for (`url`) and held by the
/// read-ahead until the file is in, so a play and a download of one account never fetch at once (a
/// play started by hand goes on beside it after `readahead::URGENT_WAIT`). The wait ends once
/// `stop` says the file is no longer wanted.
pub fn qobuz_file_in_turn(
    client: &reqwest::blocking::Client,
    gate: &str,
    stop: impl Fn() -> bool + 'static,
    url: impl FnOnce() -> Result<String, String>,
) -> Result<crate::readahead::ReadAhead, String> {
    crate::readahead::with_saving_until(stop, || {
        let hold = crate::readahead::acquire(gate).map_err(|e| e.to_string())?;
        let url = url()?;
        crate::qobuz::open_file_blocking(client, &url, hold)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Qobuz download holds its account's turn while its file comes (it used to fetch beside the
    /// account's plays): the next song's early open waits for it.
    #[test]
    fn a_qobuz_download_holds_its_accounts_turn() {
        use std::io::{BufRead, BufReader};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let at = format!("http://{}/track.flac", l.local_addr().unwrap());
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            if let Ok((c, _)) = l.accept() {
                let mut r = BufReader::new(c.try_clone().unwrap());
                let mut line = String::new();
                while r.read_line(&mut line).is_ok_and(|n| n > 0) && line != "\r\n" {
                    line.clear();
                }
                let mut c = c;
                let _ = c.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\nfLaC");
                let _ = stop_rx.recv(); // (the rest never comes until the test ends)
            }
        });
        let gate = crate::readahead::account("qobuz", "download-turn-test");
        let client = reqwest::blocking::Client::new();
        let asked = std::sync::atomic::AtomicBool::new(false);
        let file = qobuz_file_in_turn(
            &client,
            &gate,
            || false,
            || {
                asked.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(at.clone())
            },
        )
        .expect("the file opens");
        assert!(asked.load(std::sync::atomic::Ordering::SeqCst));
        // The next song's early open of the same account waits while the download's file comes
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (c2, g2) = (cancel.clone(), gate.clone());
        let next = std::thread::spawn(move || {
            crate::readahead::with_context(Some(c2), true, || crate::readahead::acquire(&g2).is_ok())
        });
        std::thread::sleep(std::time::Duration::from_millis(500));
        assert!(
            !next.is_finished(),
            "the early open waits for the download's turn"
        );
        drop(file);
        assert!(
            next.join().unwrap(),
            "and goes once the download gave its turn back"
        );
        let _ = stop_tx.send(());
    }

    #[test]
    fn names_never_leave_their_folder() {
        assert_eq!(safe_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_name("..."), "Unknown");
        assert_eq!(safe_name("AC/DC: Back\\in*Black?"), "AC_DC_ Back_in_Black_");
        assert_eq!(safe_name(&"x".repeat(300)).len(), 100);
        // Cut by bytes at a character's boundary (CJK is 3 bytes a character)
        let cjk = safe_name(&"音".repeat(100));
        assert!(cjk.len() <= 100 && cjk.chars().all(|c| c == '音'), "{cjk}");
        let m = Meta {
            title: "Says".into(),
            artist: Some("Nils Frahm".into()),
            album: Some("Spaces".into()),
            track_no: Some(3),
            ..Default::default()
        };
        assert_eq!(file_name(&m, "flac"), "03 Says.flac");
        // A later disc's songs come after the first's (track numbers start again on each disc)
        let disc2 = Meta {
            disc_no: Some(2),
            ..m.clone()
        };
        assert_eq!(file_name(&disc2, "flac"), "2-03 Says.flac");
        let disc1 = Meta {
            disc_no: Some(1),
            ..m.clone()
        };
        assert_eq!(file_name(&disc1, "flac"), "03 Says.flac");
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

    #[test]
    fn a_long_title_kept_twice_never_replaces_the_first() {
        let dir = std::env::temp_dir().join(format!("pm-dl-keep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let m = Meta {
            title: format!("Piano Concerto No. 2 {}", "x".repeat(200)),
            artist: Some("Someone".into()),
            ..Default::default()
        };
        let mut kept = Vec::new();
        for k in 0..3u8 {
            let part = dir.join(format!("p{k}.part"));
            std::fs::write(&part, [k; 4]).unwrap();
            kept.push(keep_new(&part, &dir, &m, "m4a").unwrap());
            assert!(!part.exists());
        }
        assert_eq!(
            kept.iter().collect::<std::collections::HashSet<_>>().len(),
            3,
            "{kept:?}"
        );
        for (k, p) in kept.iter().enumerate() {
            assert_eq!(std::fs::read(p).unwrap(), [k as u8; 4], "{p:?} kept its own song");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flac_tags_are_written_in_front_of_the_audio() {
        let src = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-audio/tests/fixtures/60_mono_audio.flac"
        );
        let dir = std::env::temp_dir().join(format!("pm-dl-tag-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("a.flac");
        std::fs::copy(src, &path).unwrap();
        let audio_len = |p: &Path| {
            let mut f = std::fs::File::open(p).unwrap();
            let end = flac_metadata_end(&mut f).unwrap();
            std::fs::metadata(p).unwrap().len() - end
        };
        let before = audio_len(&path);
        let m = Meta {
            title: "Says".into(),
            artist: Some("Nils Frahm".into()),
            album: Some("Spaces".into()),
            track_no: Some(3),
            disc_no: Some(2),
            ..Default::default()
        };
        let cover = (vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3], "image/jpeg".to_string());
        tag(&path, "flac", &m, Some(&cover)).unwrap();
        let t = metaflac::Tag::read_from_path(&path).unwrap();
        assert_eq!(t.get_vorbis("TITLE").unwrap().next(), Some("Says"));
        assert_eq!(t.get_vorbis("TRACKNUMBER").unwrap().next(), Some("3"));
        assert_eq!(t.get_vorbis("DISCNUMBER").unwrap().next(), Some("2"));
        assert_eq!(t.pictures().count(), 1);
        assert_eq!(audio_len(&path), before, "the audio is all there, as it was");
        assert!(!path.with_extension("tagging").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fetch_cover_blocking_guarded_blocks_unallowed_redirect() {
        use std::io::{Read, Write};
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };

        let evil = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let evil_port = evil.local_addr().unwrap().port();
        evil.set_nonblocking(true).unwrap();
        let evil_hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let evil_hits_c = evil_hits.clone();
        let stop_c = stop.clone();
        let evil_thread = std::thread::spawn(move || {
            while !stop_c.load(Ordering::Relaxed) {
                match evil.accept() {
                    Ok((mut sock, _)) => {
                        evil_hits_c.fetch_add(1, Ordering::SeqCst);
                        let _ = sock.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\nConnection: close\r\n\r\nABCD",
                        );
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        let src = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let src_port = src.local_addr().unwrap().port();
        let src_thread = std::thread::spawn(move || {
            if let Ok((mut sock, _)) = src.accept() {
                let mut buf = [0u8; 512];
                let _ = sock.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{evil_port}/cover.jpg\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes());
            }
        });

        let allow = crate::guarded::TestAllow::default();
        allow.allow_origin(&format!("http://127.0.0.1:{src_port}"));
        let got = fetch_cover_blocking_guarded(&format!("http://127.0.0.1:{src_port}/cover.jpg"), &allow);
        stop.store(true, Ordering::Relaxed);
        let _ = src_thread.join();
        let _ = evil_thread.join();

        assert!(
            got.is_none(),
            "cover redirect to unallowed origin must be blocked"
        );
        assert_eq!(evil_hits.load(Ordering::SeqCst), 0);
    }
}
