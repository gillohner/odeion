//! A file sent to be imported (`/v1/import/roon`, `/v1/playlists/import/file`): how big it may be,
//! how it is worked on beside everything else the node does, and one sent twice.

use crate::state::NodeState;
use crate::types::ImportedPlaylist;
use crate::ApiError;
use axum::extract::{FromRequest, Request};
use axum::http::{header, StatusCode};
use futures_util::StreamExt;
use pm_library::Library;
use std::time::{Duration, Instant};

/// The largest file taken. A song's line in Roon's export is some 220 bytes, about 70 as Excel:
/// 150,000 songs as CSV, three times that as Excel.
pub(crate) const FILE_LIMIT: usize = 32 << 20;

/// How much of a larger one is still read (and dropped) before the refusal: a browser that is cut
/// off while it sends sees a lost connection, not the answer.
const READ_ON: usize = 8 * FILE_LIMIT;

/// The file sent as a request's body.
pub(crate) struct ImportFile(pub(crate) Vec<u8>);

impl<S: Send + Sync> FromRequest<S> for ImportFile {
    type Rejection = ApiError;

    async fn from_request(req: Request, _: &S) -> Result<Self, ApiError> {
        let said = req.headers().get(header::CONTENT_LENGTH);
        let said = said.and_then(|v| v.to_str().ok()?.parse::<usize>().ok());
        // (nothing is kept of one that says it is larger)
        let mut file = Vec::with_capacity(said.filter(|n| *n <= FILE_LIMIT).unwrap_or(0));
        let mut size = 0;
        let mut body = req.into_body().into_data_stream();
        while let Some(part) = body.next().await {
            let part =
                part.map_err(|e| ApiError::bad_request(format!("The file did not arrive whole: {e}")))?;
            size += part.len();
            if size.max(said.unwrap_or(0)) <= FILE_LIMIT {
                file.extend_from_slice(&part);
            } else {
                file = Vec::new();
                if size > READ_ON {
                    break;
                }
            }
        }
        let why = if size > FILE_LIMIT {
            format!("It takes files of up to {} MB.", FILE_LIMIT >> 20)
        } else {
            // (unpacking takes a moment: not on a thread that answers others)
            let unpack = move || (!unpacks_too_large(&file, PART_LIMIT, WHOLE_LIMIT)).then_some(file);
            match tokio::task::spawn_blocking(unpack).await {
                Ok(Some(file)) => return Ok(Self(file)),
                _ => "Split this Excel file into parts.".into(),
            }
        };
        Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("This file is too big for the node. {why}"),
        ))
    }
}

/// The largest part of an Excel file once it is unpacked: Excel's sheet of [`FILE_LIMIT`] is some
/// 400 MB, read row by row, but the texts beside it are held whole.
const PART_LIMIT: u64 = 512 << 20;

/// The most all its parts come to: a file of [`FILE_LIMIT`] with several sheets.
const WHOLE_LIMIT: u64 = 2 * PART_LIMIT;

/// Whether an Excel file (a zip) has a part larger than `part`, or parts larger than `whole`
/// together. They are unpacked to see, up to there: the sizes the file gives may be wrong.
fn unpacks_too_large(file: &[u8], part: u64, whole: u64) -> bool {
    use std::io::Read;
    let Ok(mut zip) = zip::ZipArchive::new(std::io::Cursor::new(file)) else {
        return false;
    };
    let mut buf = vec![0u8; 64 << 10];
    let mut all = 0;
    for i in 0..zip.len() {
        // (one that can't be unpacked here can't be read by the import either)
        let Ok(mut f) = zip.by_index(i) else { continue };
        let mut size = 0;
        while let Ok(n @ 1..) = f.read(&mut buf) {
            size += n as u64;
            all += n as u64;
            if size > part || all > whole {
                return true;
            }
        }
    }
    false
}

/// Do an import on a blocking thread, one at a time: a large one takes memory many times its
/// file's size, and one sent again waits until the first is in.
pub(crate) async fn one_at_a_time<T: Send + 'static>(
    import: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let turn = TURN.lock().await;
    let done = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        import()
    });
    done.await.unwrap_or_else(|e| {
        tracing::error!("an import stopped: {e}");
        Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The node could not finish this import.",
        ))
    })
}

/// How long an import keeps the library before it lets the others at it.
const LIBRARY_TURN: Duration = Duration::from_millis(50);

/// `f` for each row, a short while at a time: matching a large library's rows takes minutes, and
/// everything else the node does waits for the library too.
pub(crate) fn in_turns<R>(
    s: &NodeState,
    rows: &[R],
    mut f: impl FnMut(&Library, &R) -> Result<(), ApiError>,
) -> Result<(), ApiError> {
    let mut rows = rows.iter();
    while !rows.as_slice().is_empty() {
        let lib = s.library.lock().expect("library poisoned");
        let since = Instant::now();
        for r in rows.by_ref() {
            f(&lib, r)?;
            if since.elapsed() > LIBRARY_TURN {
                break;
            }
        }
        drop(lib);
        // (the lock goes to whoever asks first: asked for again at once, it would stay here)
        std::thread::sleep(Duration::from_millis(1));
    }
    Ok(())
}

/// The setting with what the last [`KEPT`] imports that made a collection answered, by [`key`].
const DONE: &str = "imports.done";
const KEPT: usize = 50;

/// What an import is known by when it is sent again: the id its page gave it, and the file (a
/// page that gives another file the same id gets that one imported too).
pub(crate) fn key(id: Option<&str>, file: &[u8]) -> Option<String> {
    let id = id.map(str::trim).filter(|i| !i.is_empty())?;
    let mut h = blake3::Hasher::new();
    h.update(id.as_bytes()).update(&[0]).update(file);
    Some(h.finalize().to_hex().to_string())
}

fn done(lib: &Library) -> Result<Vec<(String, ImportedPlaylist)>, ApiError> {
    let kept = lib.get_setting(DONE)?;
    Ok(kept
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default())
}

/// What the import `key` answered before, unless its collection was deleted since.
pub(crate) fn answered(lib: &Library, key: &str) -> Result<Option<ImportedPlaylist>, ApiError> {
    let was = done(lib)?.into_iter().find(|(k, _)| k == key).map(|(_, a)| a);
    Ok(match was {
        Some(a) if lib.get_music_post(&a.id)?.is_some() => Some(a),
        _ => None,
    })
}

/// Note what the import `key` answers; in the same transaction as its collection. Without its
/// lines: the address in one can carry a sign-in, which has no place in the database or a backup.
pub(crate) fn note(lib: &Library, key: &str, answer: &ImportedPlaylist) -> Result<(), ApiError> {
    let mut all = done(lib)?;
    all.retain(|(k, _)| k != key);
    let answer = ImportedPlaylist {
        id: answer.id.clone(),
        name: answer.name.clone(),
        unresolved: Vec::new(),
        ..*answer
    };
    all.push((key.into(), answer));
    let old = all.len().saturating_sub(KEPT);
    let json = serde_json::to_string(&all[old..]).expect("strings serialize");
    Ok(lib.set_setting(DONE, &json)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// While a long import is matched, others get at the library.
    #[tokio::test]
    async fn an_import_lets_others_at_the_library() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let (s2, over) = (s.clone(), Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let ended = over.clone();
        let waits = std::thread::spawn(move || {
            let mut in_between = 0;
            while !ended.load(std::sync::atomic::Ordering::SeqCst) {
                drop(s2.library.lock());
                in_between += 1;
                std::thread::sleep(Duration::from_millis(5));
            }
            in_between
        });
        let mut seen = Vec::new();
        in_turns(&s, &(0..60).collect::<Vec<_>>(), |_, n| {
            std::thread::sleep(Duration::from_millis(20));
            seen.push(*n);
            Ok(())
        })
        .unwrap();
        over.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(seen, (0..60).collect::<Vec<_>>());
        let n = waits.join().unwrap();
        assert!(n >= 3, "{n} in over a second");
    }

    #[test]
    fn the_last_imports_answers_are_noted() {
        let lib = Library::open_in_memory().unwrap();
        let line = crate::types::DescribedTrack::default();
        let answer = |id: &str| ImportedPlaylist {
            id: id.into(),
            name: "Mix".into(),
            parsed: 40,
            imported: 20,
            unresolved: vec![line.clone(); 20],
            kept: 15,
        };
        for n in 0..KEPT + 5 {
            note(&lib, &format!("k{n}"), &answer("c")).unwrap();
        }
        note(&lib, "k20", &answer("d")).unwrap();
        let kept = done(&lib).unwrap();
        assert_eq!(kept.len(), KEPT);
        assert_eq!(kept[0].0, "k5");
        let (k, last) = &kept[KEPT - 1];
        assert_eq!((k.as_str(), last.id.as_str()), ("k20", "d"));
        assert_eq!((last.parsed, last.imported, last.kept), (40, 20, 15));
        assert!(last.unresolved.is_empty());
        assert_eq!((key(None, b"x"), key(Some(" "), b"x")), (None, None));
        assert_ne!(key(Some("a"), b"x"), key(Some("a"), b"y"));
    }

    /// Excel files are packed: what counts for the memory is what comes out.
    #[test]
    fn a_workbook_that_unpacks_too_large_is_refused() {
        let packed = |parts: usize, size: usize| {
            use std::io::Write;
            let mut z = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
            for n in 0..parts {
                z.start_file(format!("xl/{n}.xml"), zip::write::SimpleFileOptions::default())
                    .unwrap();
                z.write_all(&vec![b' '; size]).unwrap();
            }
            z.finish().unwrap().into_inner()
        };
        let most = 1 << 20;
        let too_large = |file: &[u8]| unpacks_too_large(file, most as u64, 2 * most as u64);
        assert!(packed(1, most + 1).len() < most / 100);
        assert!(too_large(&packed(1, most + 1)));
        assert!(!too_large(&packed(1, most)));
        assert!(!too_large(b"PK\x03\x04 not a zip"));
        assert!(!too_large(b"Title,Artist\n"));
        // Whatever size the file gives for it
        let mut says_less = packed(1, most + 1);
        let real = (most as u32 + 1).to_le_bytes();
        let at: Vec<usize> = (0..says_less.len() - 4)
            .filter(|i| says_less[*i..i + 4] == real)
            .collect();
        assert_eq!(at.len(), 2, "beside the part and in the list of parts");
        for i in at {
            says_less[i..i + 4].copy_from_slice(&9u32.to_le_bytes());
        }
        assert!(too_large(&says_less));
        // Several parts, each within the limit
        assert!(!too_large(&packed(2, most)));
        assert!(too_large(&packed(3, most)));
    }
}
