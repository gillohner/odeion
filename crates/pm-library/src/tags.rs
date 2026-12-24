//! Container probing and tag reading.
//!
//! FLAC, ALAC/M4A, WAV and AIFF go through symphonia 0.6's probe and its
//! metadata revisions; DSF and DFF go through [`crate::dsd`] and the `id3`
//! crate. WAV and AIFF additionally get their ID3v2 chunk read with the `id3`
//! crate, because that is where MusicBrainz ids live in those containers
//! (RIFF INFO has no fields for them).
//!
//! What symphonia 0.6 exposes (verified against symphonia-metadata 0.6.1):
//!
//! | container | key → `StandardTag` |
//! | :-- | :-- |
//! | FLAC (Vorbis comments) | `musicbrainz_trackid` → `MusicBrainzTrackId` (Picard writes the **recording** MBID here), `musicbrainz_recordingid` → `MusicBrainzRecordingId`, `musicbrainz_albumid` → `MusicBrainzAlbumId`, `musicbrainz_releasegroupid`, `musicbrainz_artistid`, `musicbrainz_albumartistid`, `isrc` → `IdentIsrc`, `barcode` → `IdentBarcode`, `upc`, `acoustid_id`, `replaygain_track_gain` |
//! | MP4 (iTunes freeform `----:com.apple.iTunes:…`) | `musicbrainz track id` → `MusicBrainzTrackId`, `musicbrainz album id`, `musicbrainz release group id`, `musicbrainz artist id`, `musicbrainz album artist id`, `isrc`, `barcode`, `acoustid id`, `replaygain_track_gain` |
//! | ID3v2 (AIFF chunk, and WAV when symphonia reads it) | `TSRC` → `IdentIsrc`; MusicBrainz ids are `TXXX` frames with a `DESCRIPTION` sub-field (`MusicBrainz Track Id`, …) which this module reads from the raw tag |
//! | RIFF INFO (WAV) | `INAM` title, `IART` artist, `IPRD` album, `ITRK` track, `ICRD` date; no identifiers |

use crate::dsd;
use crate::error::{LibraryError, Result};
use pm_model::{AudioFormat, Isrc, Mbid, Upc};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use symphonia::core::checksum::{Crc16Ansi, Crc8Ccitt};
use symphonia::core::codecs::audio::well_known as codec;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, TrackType};
use symphonia::core::io::{MediaSourceStream, Monitor};
use symphonia::core::meta::{MetadataOptions, RawValue, StandardTag, Tag};
use symphonia::core::units::TimeBase;

/// Everything the scanner wants from a file's tags.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TagSet {
    pub title: Option<String>,
    /// Embedded cover art (front cover preferred), when the file has one.
    pub picture: Option<Picture>,
    pub artists: Vec<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    /// A compilation: the compilation flag (ID3 `TCMP`, MP4 `cpil`, Vorbis `COMPILATION`), or
    /// MusicBrainz's release type naming one. An album without an album artist then belongs to
    /// "Various Artists".
    pub compilation: bool,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    pub total_discs: Option<u32>,
    pub year: Option<i32>,
    pub recording_mbid: Option<Mbid>,
    pub release_mbid: Option<Mbid>,
    pub release_group_mbid: Option<Mbid>,
    pub artist_mbids: Vec<Mbid>,
    /// The `ARTISTS` tag (Picard's one value per artist), when the file has it: exact, so it wins
    /// over splitting the display credit.
    pub artist_list: Vec<String>,
    pub isrc: Option<Isrc>,
    pub upc: Option<Upc>,
    pub acoustid: Option<String>,
    pub replaygain_track_gain_db: Option<f32>,
    pub replaygain_album_gain_db: Option<f32>,
    /// Genres, split on `;`, `/`, `,` and NUL, trimmed, de-duplicated case-insensitively.
    pub genres: Vec<String>,
    /// Embedded lyrics (Vorbis `LYRICS`/`UNSYNCEDLYRICS`, ID3 `USLT`, MP4 `©lyr`).
    pub lyrics: Option<String>,
}

impl TagSet {
    /// Add genres from one tag value (which may list several).
    pub fn push_genre(&mut self, value: &str) {
        for g in value.split([';', '/', ',', '\0']) {
            let g = g.trim();
            if g.is_empty() || self.genres.iter().any(|x| x.eq_ignore_ascii_case(g)) {
                continue;
            }
            self.genres.push(g.to_string());
        }
    }
}

/// An embedded image.
#[derive(Clone, PartialEq, Eq, Default)]
pub struct Picture {
    pub mime: String,
    pub data: Vec<u8>,
}

impl std::fmt::Debug for Picture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Picture({} bytes, {})", self.data.len(), self.mime)
    }
}

impl Picture {
    /// File extension for the MIME type.
    pub fn extension(&self) -> &'static str {
        match self.mime.to_ascii_lowercase().as_str() {
            "image/png" => "png",
            "image/webp" => "webp",
            "image/gif" => "gif",
            _ => "jpg",
        }
    }
}

/// What the container says about the audio.
#[derive(Debug, Clone, PartialEq)]
pub struct FileProbe {
    /// `flac`, `alac`, `wav`, `aiff`, `dsf`, `dff`.
    pub container: String,
    pub format: AudioFormat,
    pub duration_ms: Option<u64>,
}

/// Extensions the scanner accepts, lowercase.
pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    "flac", "m4a", "alac", "wav", "wave", "aif", "aiff", "dsf", "dff", "mp3", "ogg", "oga",
];

pub fn is_supported(path: &Path) -> bool {
    extension(path)
        .map(|e| SUPPORTED_EXTENSIONS.contains(&e.as_str()))
        .unwrap_or(false)
}

fn extension(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
}

/// Probe the container and read its tags.
pub fn probe_and_read(path: &Path) -> Result<(FileProbe, TagSet)> {
    let ext = extension(path).ok_or_else(|| LibraryError::Unsupported(path.to_path_buf()))?;
    match ext.as_str() {
        "dsf" | "dff" => probe_dsd(path),
        "flac" | "m4a" | "alac" | "wav" | "wave" | "aif" | "aiff" | "mp3" | "ogg" | "oga" => {
            probe_symphonia(path, &ext)
        }
        _ => Err(LibraryError::Unsupported(path.to_path_buf())),
    }
}

fn probe_dsd(path: &Path) -> Result<(FileProbe, TagSet)> {
    let h = dsd::read_header(path)?;
    let probe = FileProbe {
        container: h.container.name().to_string(),
        format: h.format,
        duration_ms: h.duration_ms(),
    };
    let tags = match &h.id3 {
        Some(bytes) => match id3::Tag::read_from2(std::io::Cursor::new(bytes)) {
            Ok(t) => from_id3(&t),
            Err(e) => {
                tracing::warn!(path = %path.display(), "unreadable ID3 tag in DSD file: {e}");
                TagSet::default()
            }
        },
        None => TagSet::default(),
    };
    Ok((probe, tags))
}

fn probe_symphonia(path: &Path, ext: &str) -> Result<(FileProbe, TagSet)> {
    let file = File::open(path).map_err(|e| LibraryError::Io {
        path: path.to_path_buf(),
        source: e,
    })?;
    probe_media(path, ext, Box::new(file), Reach::Local, &|| {
        id3::Tag::read_from_path(path)
    })
}

/// A file the scanner reads from somewhere other than the local disk (a WebDAV share):
/// seekable, with a known length. Tags sit at the start (and ID3 in WAV/AIFF at a known
/// chunk), so a ranged reader fetches only those parts.
pub trait RemoteRead: std::io::Read + std::io::Seek + Send + Sync {
    fn byte_len(&self) -> Option<u64>;
}

struct RemoteSource(Box<dyn RemoteRead>);

impl std::io::Read for RemoteSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.0.read(buf)
    }
}

impl std::io::Seek for RemoteSource {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        self.0.seek(pos)
    }
}

impl symphonia::core::io::MediaSource for RemoteSource {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        self.0.byte_len()
    }
}

/// [`probe_and_read`] for a remote file: `name` gives the extension (and names it in errors);
/// `open` opens it, once for the probe and once more for an ID3 tag. DSD files are local only.
pub fn probe_and_read_from(
    name: &Path,
    open: &dyn Fn() -> std::io::Result<Box<dyn RemoteRead>>,
) -> Result<(FileProbe, TagSet)> {
    let ext = extension(name).ok_or_else(|| LibraryError::Unsupported(name.to_path_buf()))?;
    if !matches!(
        ext.as_str(),
        "flac" | "m4a" | "alac" | "wav" | "wave" | "aif" | "aiff" | "mp3" | "ogg" | "oga"
    ) {
        return Err(LibraryError::Unsupported(name.to_path_buf()));
    }
    let src = open().map_err(|e| LibraryError::Io {
        path: name.to_path_buf(),
        source: e,
    })?;
    probe_media(name, &ext, Box::new(RemoteSource(src)), Reach::Remote, &|| {
        let r = open().map_err(id3::Error::from)?;
        id3::Tag::read_from2(r)
    })
}

/// Where the bytes of a probed file come from: a file asked for over the network is never read
/// whole only to work out its length.
#[derive(Clone, Copy, PartialEq)]
enum Reach {
    Local,
    Remote,
}

/// The probe itself, on any media source; `id3` reads the file's ID3 tag (WAV, AIFF, MP3).
fn probe_media(
    path: &Path,
    ext: &str,
    source: Box<dyn symphonia::core::io::MediaSource>,
    reach: Reach,
    id3: &dyn Fn() -> std::result::Result<id3::Tag, id3::Error>,
) -> Result<(FileProbe, TagSet)> {
    let mss = MediaSourceStream::new(source, Default::default());
    let mut hint = Hint::new();
    hint.with_extension(ext);
    let bad = |reason: String| LibraryError::Probe {
        path: path.to_path_buf(),
        reason,
    };
    let mut format = symphonia::default::get_probe()
        .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
        .map_err(|e| bad(e.to_string()))?;

    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| bad("no audio track".into()))?;
    let track_id = track.id;
    let time_base = track.time_base;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or_else(|| bad("no audio codec parameters".into()))?;
    let rate = params
        .sample_rate
        .ok_or_else(|| bad("unknown sample rate".into()))?;
    let channels = params
        .channels
        .as_ref()
        .map(|c| c.count())
        .ok_or_else(|| bad("unknown channel count".into()))?;
    let bits = params
        .bits_per_sample
        .or(params.bits_per_coded_sample)
        .or_else(|| alac_bits(params))
        .or_else(|| default_bits(params.codec))
        .ok_or_else(|| bad("unknown bit depth".into()))?;
    let audio_format = AudioFormat::pcm(rate, bits as u8, channels as u8);
    audio_format.validate().map_err(|e| bad(e.to_string()))?;

    let header_duration_ms = track
        .num_frames
        .filter(|&n| n > 0)
        .map(|n| ts_to_ms(n, None, rate))
        .or_else(|| {
            let tb = time_base?;
            let d = track.duration?;
            if d.get() == 0 {
                return None;
            }
            let ts = symphonia::core::units::Timestamp::from(i64::try_from(d.get()).ok()?);
            let t = tb.calc_time_saturating(ts);
            Some(u64::try_from(t.as_millis().max(0)).unwrap_or(u64::MAX).max(1))
        });

    let is_isomp4 = format.format_info().short_name == "isomp4";
    let is_flac = params.codec == codec::CODEC_ID_FLAC;
    let extra_data = params.extra_data.clone();

    let container = match params.codec {
        codec::CODEC_ID_FLAC => "flac",
        codec::CODEC_ID_ALAC => "alac",
        codec::CODEC_ID_MP3 => "mp3",
        codec::CODEC_ID_AAC => "aac",
        codec::CODEC_ID_VORBIS => "vorbis",
        _ => match format.format_info().short_name {
            "wav" | "wave" | "riff" => "wav",
            "aiff" | "aif" => "aiff",
            other => other,
        },
    }
    .to_string();

    let mut tags = TagSet::default();
    {
        let mut md = format.metadata();
        // Walk every revision, oldest first; later ones win on conflict.
        loop {
            if let Some(rev) = md.current() {
                merge_symphonia_tags(&mut tags, &rev.media.tags);
                merge_visuals(&mut tags, &rev.media.visuals);
                for pt in &rev.per_track {
                    merge_symphonia_tags(&mut tags, &pt.metadata.tags);
                    merge_visuals(&mut tags, &pt.metadata.visuals);
                }
            }
            if md.pop().is_none() {
                break;
            }
        }
    }

    // WAV/AIFF/MP3: the ID3v2 tag is authoritative for identifiers.
    if matches!(container.as_str(), "wav" | "aiff" | "mp3") {
        match id3() {
            Ok(t) => tags.merge_from(from_id3(&t)),
            Err(e) if matches!(e.kind, id3::ErrorKind::NoTag) => {}
            Err(e) => tracing::warn!(path = %path.display(), "unreadable ID3 chunk: {e}"),
        }
    }

    let duration_ms = if is_isomp4 {
        // (a fragmented file's header can name its first fragment alone)
        fragmented_mp4_duration_ms(format, header_duration_ms, reach, track_id, time_base, rate)
    } else {
        header_duration_ms.or_else(|| {
            if is_flac {
                flac_duration_ms(
                    format,
                    &hint,
                    reach,
                    track_id,
                    time_base,
                    rate,
                    extra_data.as_deref(),
                )
            } else if reach == Reach::Local {
                packet_walk_duration_ms(&mut *format, track_id, time_base, rate)
            } else {
                None
            }
        })
    };

    Ok((
        FileProbe {
            container,
            format: audio_format,
            duration_ms,
        },
        tags,
    ))
}

fn ts_to_ms(ts: u64, time_base: Option<TimeBase>, rate: u32) -> u64 {
    let (num, den) = match time_base {
        Some(tb) => (u128::from(tb.numer.get()), u128::from(tb.denom.get())),
        None => (1, u128::from(rate)),
    };
    let ms = (u128::from(ts) * num * 1000) / den.max(1);
    u64::try_from(ms).unwrap_or(u64::MAX).max(1)
}

/// The first timestamp of the track's packets and the end of its last one; `None` when the file
/// can't be read to its end (a length from a part of it would be wrong, and kept).
fn packet_span(format: &mut dyn FormatReader, track_id: u32) -> Option<(u64, u64)> {
    let mut span: Option<(i64, i64)> = None;
    loop {
        match format.next_packet() {
            Ok(Some(pkt)) if pkt.track_id == track_id => {
                let start = pkt.pts.get();
                let end = start.saturating_add(i64::try_from(pkt.dur.get()).unwrap_or(i64::MAX));
                span = Some(span.map_or((start, end), |(s, e)| (s.min(start), e.max(end))));
            }
            Ok(Some(_)) => {}
            Ok(None) => break,
            // (a file cut off inside a packet ends there)
            Err(symphonia::core::errors::Error::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break
            }
            Err(_) => return None,
        }
    }
    let (start, end) = span?;
    // (samples before 0 are the encoder's own and are not played)
    Some((start.max(0) as u64, end.max(0) as u64))
}

fn packet_walk_duration_ms(
    format: &mut dyn FormatReader,
    track_id: u32,
    time_base: Option<TimeBase>,
    rate: u32,
) -> Option<u64> {
    let (start, end) = packet_span(format, track_id)?;
    (end > start).then(|| ts_to_ms(end - start, time_base, rate))
}

/// A FLAC without its length: from its last frame, else (a local file) from all of its packets.
fn flac_duration_ms(
    mut format: Box<dyn FormatReader + '_>,
    hint: &Hint,
    reach: Reach,
    track_id: u32,
    time_base: Option<TimeBase>,
    rate: u32,
    extra_data: Option<&[u8]>,
) -> Option<u64> {
    // (a recording cut out of a longer one keeps its frame numbers: it starts at its first one's)
    let first = loop {
        match format.next_packet() {
            Ok(Some(p)) if p.track_id == track_id => break p.pts.get().max(0) as u64,
            Ok(Some(_)) => {}
            _ => return None,
        }
    };
    let mut mss = format.into_inner();
    if let Some(end) = flac_tail_end(&mut mss, extra_data) {
        return (end > first).then(|| ts_to_ms(end - first, None, rate));
    }
    if reach == Reach::Remote {
        return None;
    }
    mss.seek(SeekFrom::Start(0)).ok()?;
    let mut again = symphonia::default::get_probe()
        .probe(hint, mss, FormatOptions::default(), MetadataOptions::default())
        .ok()?;
    packet_walk_duration_ms(&mut *again, track_id, time_base, rate)
}

/// The length of an MP4 whose sound comes in fragments (moof + mdat), added up from them; any
/// other MP4 keeps its header's. For a remote file only when its header has none.
fn fragmented_mp4_duration_ms(
    format: Box<dyn FormatReader + '_>,
    header: Option<u64>,
    reach: Reach,
    track_id: u32,
    time_base: Option<TimeBase>,
    rate: u32,
) -> Option<u64> {
    if header.is_some() && reach == Reach::Remote {
        return header;
    }
    let mut mss = format.into_inner();
    // (unreadable part way: the header's or none, never the length of a part)
    let fragments = isomp4_fragment_duration_ms(&mut mss, reach, track_id, time_base, rate).unwrap_or(None);
    header.max(fragments)
}

/// `Ok(None)`: not fragmented, or no length to be had from its fragments.
fn isomp4_fragment_duration_ms(
    mss: &mut MediaSourceStream<'_>,
    reach: Reach,
    track_id: u32,
    time_base: Option<TimeBase>,
    rate: u32,
) -> std::io::Result<Option<u64>> {
    const MAX_META_BOX: u64 = 16 << 20;
    // (a broken file of tiny boxes; and each fragment of a remote file is a request of its own)
    const MAX_BOXES: usize = 200_000;
    const MAX_REMOTE_FRAGMENTS: usize = 100;
    let end = mss.seek(SeekFrom::End(0))?;
    mss.seek(SeekFrom::Start(0))?;

    let mut trex_default_dur = 0u32;
    let mut mdhd_timescale: Option<u32> = None;
    let mut len = 0u64;
    let mut pending = 0u64;
    let mut fragments = 0usize;
    let mut boxes = 0usize;
    let mut moov: Option<(u64, u64)> = None;
    let mut pos = 0u64;

    while end.saturating_sub(pos) >= 8 {
        boxes += 1;
        if boxes > MAX_BOXES {
            return Ok(None);
        }
        let mut hdr_buf = [0u8; 8];
        mss.read_exact(&mut hdr_buf)?;
        let size32 = u64::from(u32::from_be_bytes([
            hdr_buf[0], hdr_buf[1], hdr_buf[2], hdr_buf[3],
        ]));
        let typ = [hdr_buf[4], hdr_buf[5], hdr_buf[6], hdr_buf[7]];
        let (size, hdr_len) = if size32 == 1 {
            if end - pos < 16 {
                break;
            }
            let mut ext = [0u8; 8];
            mss.read_exact(&mut ext)?;
            (u64::from_be_bytes(ext), 16u64)
        } else if size32 == 0 {
            (end - pos, 8u64)
        } else {
            (size32, 8u64)
        };
        let Some(next) = pos.checked_add(size) else {
            break;
        };
        if size < hdr_len {
            return Ok(None); // (no box: a broken file)
        }
        // (cut off by the end of the file: what came before it counts)
        if next > end {
            break;
        }
        let payload = (pos + hdr_len, size - hdr_len);
        match &typ {
            b"mdat" if fragments == 0 => return Ok(None), // (the sound of a plain MP4)
            // (counted once its sound is all there: the last one of a cut file is not)
            b"mdat" => len = len.saturating_add(std::mem::take(&mut pending)),
            // (read only once a fragment follows: a plain file's holds its cover)
            b"moov" if payload.1 <= MAX_META_BOX => moov = Some(payload),
            b"moof" => {
                if payload.1 > MAX_META_BOX {
                    return Ok(None);
                }
                fragments += 1;
                if reach == Reach::Remote && fragments > MAX_REMOTE_FRAGMENTS {
                    return Ok(None);
                }
                if let Some((at, len)) = moov.take() {
                    let buf = read_at(mss, at, len)?;
                    parse_moov_defaults(&buf, track_id, &mut trex_default_dur, &mut mdhd_timescale);
                }
                let buf = read_at(mss, payload.0, payload.1)?;
                pending = pending.saturating_add(moof_duration(&buf, track_id, trex_default_dur));
            }
            _ => {}
        }
        mss.seek(SeekFrom::Start(next))?;
        pos = next;
    }

    if len == 0 {
        return Ok(None);
    }
    let tb = time_base.or_else(|| {
        mdhd_timescale
            .and_then(std::num::NonZeroU32::new)
            .map(TimeBase::from_recip)
    });
    Ok(Some(ts_to_ms(len, tb, rate)))
}

fn read_at(mss: &mut MediaSourceStream<'_>, at: u64, len: u64) -> std::io::Result<Vec<u8>> {
    mss.seek(SeekFrom::Start(at))?;
    let mut buf = vec![0u8; len as usize];
    mss.read_exact(&mut buf)?;
    Ok(buf)
}

fn iter_mp4_boxes(mut data: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    std::iter::from_fn(move || {
        if data.len() < 8 {
            return None;
        }
        let size32 = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
        let typ = [data[4], data[5], data[6], data[7]];
        let (size, hdr) = if size32 == 1 {
            if data.len() < 16 {
                return None;
            }
            let sz = usize::try_from(u64::from_be_bytes(data[8..16].try_into().ok()?)).ok()?;
            (sz, 16)
        } else if size32 == 0 {
            (data.len(), 8)
        } else {
            (size32, 8)
        };
        if size < hdr || size > data.len() {
            return None;
        }
        let payload = &data[hdr..size];
        data = &data[size..];
        Some((typ, payload))
    })
}

fn parse_moov_defaults(
    moov: &[u8],
    track_id: u32,
    trex_default_dur: &mut u32,
    mdhd_timescale: &mut Option<u32>,
) {
    for (typ, p) in iter_mp4_boxes(moov) {
        if &typ == b"mvex" {
            for (t2, p2) in iter_mp4_boxes(p) {
                if &t2 == b"trex" && p2.len() >= 16 {
                    let tid = u32::from_be_bytes(p2[4..8].try_into().unwrap());
                    if tid == track_id {
                        *trex_default_dur = u32::from_be_bytes(p2[12..16].try_into().unwrap());
                    }
                }
            }
        } else if &typ == b"trak" {
            let mut tid = None;
            let mut ts = None;
            for (t2, p2) in iter_mp4_boxes(p) {
                if &t2 == b"tkhd" && !p2.is_empty() {
                    let off = if p2[0] == 0 { 12 } else { 20 };
                    if p2.len() >= off + 4 {
                        tid = Some(u32::from_be_bytes(p2[off..off + 4].try_into().unwrap()));
                    }
                } else if &t2 == b"mdia" {
                    for (t3, p3) in iter_mp4_boxes(p2) {
                        if &t3 == b"mdhd" && !p3.is_empty() {
                            let off = if p3[0] == 0 { 12 } else { 20 };
                            if p3.len() >= off + 4 {
                                ts = Some(u32::from_be_bytes(p3[off..off + 4].try_into().unwrap()));
                            }
                        }
                    }
                }
            }
            if tid == Some(track_id) && ts.is_some() {
                *mdhd_timescale = ts;
            }
        }
    }
}

/// How long the track's sound in one fragment is. Its place on the file's clock doesn't matter: a
/// file cut out of a longer stream doesn't start at 0, and one can have a hole.
fn moof_duration(moof: &[u8], track_id: u32, trex_default_dur: u32) -> u64 {
    let mut dur = 0u64;
    for (typ, traf) in iter_mp4_boxes(moof) {
        if &typ != b"traf" {
            continue;
        }
        let mut matches_track = false;
        let mut tfhd_dur: Option<u32> = None;
        let mut truns: Vec<&[u8]> = Vec::new();
        for (t2, p2) in iter_mp4_boxes(traf) {
            match &t2 {
                b"tfhd" if p2.len() >= 8 => {
                    let flags = u32::from_be_bytes([0, p2[1], p2[2], p2[3]]);
                    let tid = u32::from_be_bytes(p2[4..8].try_into().unwrap());
                    if tid != track_id {
                        matches_track = false;
                        break;
                    }
                    matches_track = true;
                    let mut off = 8;
                    if flags & 0x01 != 0 {
                        off += 8;
                    }
                    if flags & 0x02 != 0 {
                        off += 4;
                    }
                    if flags & 0x08 != 0 && p2.len() >= off + 4 {
                        tfhd_dur = Some(u32::from_be_bytes(p2[off..off + 4].try_into().unwrap()));
                    }
                }
                b"trun" => truns.push(p2),
                _ => {}
            }
        }
        if !matches_track {
            continue;
        }
        let def_dur = u64::from(tfhd_dur.unwrap_or(trex_default_dur));
        let mut traf_dur = 0u64;
        for p in truns {
            if p.len() < 8 {
                continue;
            }
            let flags = u32::from_be_bytes([0, p[1], p[2], p[3]]);
            let count = u32::from_be_bytes(p[4..8].try_into().unwrap()) as usize;
            let mut off = 8usize;
            if flags & 0x001 != 0 {
                off += 4;
            }
            if flags & 0x004 != 0 {
                off += 4;
            }
            let has_dur = flags & 0x100 != 0;
            let stride = ((flags & 0x100 != 0) as usize
                + (flags & 0x200 != 0) as usize
                + (flags & 0x400 != 0) as usize
                + (flags & 0x800 != 0) as usize)
                * 4;
            if has_dur {
                for _ in 0..count {
                    if off + 4 > p.len() {
                        break;
                    }
                    traf_dur = traf_dur
                        .saturating_add(u64::from(u32::from_be_bytes(p[off..off + 4].try_into().unwrap())));
                    off += stride;
                }
            } else {
                traf_dur = traf_dur.saturating_add((count as u64).saturating_mul(def_dur));
            }
        }
        dur = dur.saturating_add(traf_dur);
    }
    dur
}

struct FlacStreamInfo {
    min_block: u16,
    max_block: u16,
    max_frame: usize,
    rate: u32,
    channels: u8,
    bps: u8,
}

impl FlacStreamInfo {
    fn parse(extra: &[u8]) -> Option<Self> {
        if extra.len() < 18 {
            return None;
        }
        let min_block = u16::from_be_bytes([extra[0], extra[1]]);
        let max_block = u16::from_be_bytes([extra[2], extra[3]]);
        if min_block == 0 || max_block < min_block {
            return None;
        }
        let max_frame = u32::from_be_bytes([0, extra[7], extra[8], extra[9]]) as usize;
        let rate = (u32::from(extra[10]) << 12) | (u32::from(extra[11]) << 4) | (u32::from(extra[12]) >> 4);
        let channels = ((extra[12] >> 1) & 0x07) + 1;
        let bps = (((extra[12] & 0x01) << 4) | (extra[13] >> 4)) + 1;
        Some(Self {
            min_block,
            max_block,
            max_frame,
            rate,
            channels,
            bps,
        })
    }

    fn is_fixed(&self) -> bool {
        self.min_block == self.max_block
    }
}

fn decode_flac_utf8(buf: &[u8]) -> Option<(u64, usize)> {
    let b0 = *buf.first()?;
    if b0 < 0x80 {
        return Some((u64::from(b0), 1));
    }
    let ones = b0.leading_ones() as usize;
    if !(2..=7).contains(&ones) || buf.len() < ones {
        return None;
    }
    let mask = 0xffu8.checked_shr(ones as u32 + 1).unwrap_or(0);
    let mut val = u64::from(b0 & mask);
    for &b in &buf[1..ones] {
        if (b & 0xC0) != 0x80 {
            return None;
        }
        val = (val << 6) | u64::from(b & 0x3F);
    }
    Some((val, ones))
}

fn parse_flac_frame_header(slice: &[u8], si: &FlacStreamInfo) -> Option<(usize, u64, u16)> {
    if slice.len() < 6 || slice[0] != 0xFF || (slice[1] & 0xFE) != 0xF8 {
        return None;
    }
    let variable = (slice[1] & 0x01) != 0;
    if si.is_fixed() == variable {
        return None;
    }
    let desc = u16::from_be_bytes([slice[2], slice[3]]);
    if (desc & 0x0001) != 0 {
        return None;
    }
    let bs_code = (desc >> 12) & 0x0F;
    let sr_code = (desc >> 8) & 0x0F;
    let ch_code = ((desc >> 4) & 0x0F) as u8;
    let bps_code = (desc >> 1) & 0x07;

    let ch = match ch_code {
        0..=7 => ch_code + 1,
        8..=10 => 2,
        _ => return None,
    };
    if ch != si.channels {
        return None;
    }
    let bps = match bps_code {
        0 => None,
        1 => Some(8),
        2 => Some(12),
        4 => Some(16),
        5 => Some(20),
        6 => Some(24),
        7 => Some(32),
        _ => return None,
    };
    if bps.is_some_and(|b| b != si.bps) {
        return None;
    }

    let (seq, seq_len) = decode_flac_utf8(&slice[4..])?;
    let start_sample = if variable {
        if seq > 0x000f_ffff_ffff {
            return None;
        }
        seq
    } else {
        if seq > 0x7fff_ffff {
            return None;
        }
        seq.checked_mul(u64::from(si.min_block))?
    };
    let mut pos = 4 + seq_len;

    let block_samples: u16 = match bs_code {
        1 => 192,
        2..=5 => 576 << (bs_code - 2),
        6 => {
            let v = *slice.get(pos)?;
            pos += 1;
            u16::from(v) + 1
        }
        7 => {
            let v = u16::from_be_bytes([*slice.get(pos)?, *slice.get(pos + 1)?]);
            if v == 0xFFFF {
                return None;
            }
            pos += 2;
            v + 1
        }
        8..=15 => 256 << (bs_code - 8),
        _ => return None,
    };
    if block_samples == 0 || block_samples > si.max_block {
        return None;
    }

    let frame_rate = match sr_code {
        0 => None,
        1 => Some(88_200),
        2 => Some(176_400),
        3 => Some(192_000),
        4 => Some(8_000),
        5 => Some(16_000),
        6 => Some(22_050),
        7 => Some(24_000),
        8 => Some(32_000),
        9 => Some(44_100),
        10 => Some(48_000),
        11 => Some(96_000),
        12 => {
            let v = *slice.get(pos)?;
            pos += 1;
            Some(u32::from(v) * 1000)
        }
        13 => {
            let v = u16::from_be_bytes([*slice.get(pos)?, *slice.get(pos + 1)?]);
            pos += 2;
            Some(u32::from(v))
        }
        14 => {
            let v = u16::from_be_bytes([*slice.get(pos)?, *slice.get(pos + 1)?]);
            pos += 2;
            Some(u32::from(v) * 10)
        }
        _ => return None,
    };
    if frame_rate.is_some_and(|r| r == 0 || r != si.rate) {
        return None;
    }

    let crc8_expected = *slice.get(pos)?;
    let mut crc8 = Crc8Ccitt::new(0);
    crc8.process_buf_bytes(&slice[..pos]);
    if crc8.crc() != crc8_expected {
        return None;
    }
    Some((pos + 1, start_sample, block_samples))
}

fn flac_crc16_matches(frame: &[u8]) -> bool {
    if frame.len() < 8 {
        return false;
    }
    let (body, tail) = frame.split_at(frame.len() - 2);
    let expected = u16::from_be_bytes([tail[0], tail[1]]);
    let mut crc16 = Crc16Ansi::new(0);
    crc16.process_buf_bytes(body);
    crc16.crc() == expected
}

/// The sample number after the last frame of a FLAC, read from its end.
fn flac_tail_end(mss: &mut MediaSourceStream<'_>, extra_data: Option<&[u8]>) -> Option<u64> {
    // Sums taken over all candidates together: a file made of false frame headers ends here
    const MAX_SUMMED: usize = 64 << 20;
    const MAX_CANDIDATES: usize = 20_000;
    let left = std::cell::Cell::new(MAX_SUMMED);
    let may_sum = |n: usize| {
        let ok = left.get() >= n;
        left.set(left.get().saturating_sub(n));
        ok
    };
    let sums = |frame: &[u8]| may_sum(frame.len()) && flac_crc16_matches(frame);
    let si = FlacStreamInfo::parse(extra_data?)?;
    let file_len = mss.seek(SeekFrom::End(0)).ok()?;
    if file_len == 0 {
        return None;
    }
    let w1 = (si.max_frame.max(32 * 1024) * 4).clamp(128 * 1024, 512 * 1024) as u64;
    let windows = if file_len > w1 {
        [w1, 2 * 1024 * 1024]
    } else {
        [w1, w1]
    };

    for &win in &windows {
        let start = file_len.saturating_sub(win);
        if mss.seek(SeekFrom::Start(start)).is_err() {
            return None;
        }
        let mut buf = vec![0u8; (file_len - start) as usize];
        mss.read_exact(&mut buf).ok()?;
        let end_id3 =
            (buf.len() >= 128 && &buf[buf.len() - 128..buf.len() - 125] == b"TAG").then(|| buf.len() - 128);
        let max_scan = si.max_frame.max(256 * 1024);

        let mut cands: Vec<(usize, usize, u64, u16)> = Vec::new();
        let mut i = 0usize;
        while i + 6 <= buf.len() {
            if buf[i] == 0xFF && (buf[i + 1] & 0xFE) == 0xF8 {
                if let Some((hlen, start_sample, bsamples)) = parse_flac_frame_header(&buf[i..], &si) {
                    cands.push((i, hlen, start_sample, bsamples));
                    if cands.len() > MAX_CANDIDATES {
                        return None;
                    }
                }
            }
            i += 1;
        }

        // Fast path: check from the last candidate backward for a frame whose CRC-16 ends at EOF (or ID3v1).
        for &(pos, hlen, start_sample, bsamples) in cands.iter().rev() {
            for end in [Some(buf.len()), end_id3].into_iter().flatten() {
                if pos + hlen + 2 <= end && end - pos <= max_scan && sums(&buf[pos..end]) {
                    return Some(start_sample.saturating_add(u64::from(bsamples)));
                }
            }
        }

        // Fallback within the tail buffer (e.g. trailing APEv2/padding after the last frame):
        // find the latest pair of adjacent frames linked by CRC-16 and sample continuity.
        for w in (0..cands.len()).rev() {
            let (p2, h2, s2, b2) = cands[w];
            let has_prev = cands[..w]
                .iter()
                .rev()
                .take_while(|&&(p1, ..)| p2 - p1 <= max_scan)
                .any(|&(p1, h1, s1, b1)| {
                    p1 + h1 + 2 <= p2 && s1.saturating_add(u64::from(b1)) == s2 && sums(&buf[p1..p2])
                });
            if !has_prev {
                continue;
            }
            let limit = (p2 + max_scan).min(buf.len());
            if !may_sum(limit - p2) {
                return None;
            }
            let mut crc16 = Crc16Ansi::new(0);
            let body_start = p2 + h2;
            crc16.process_buf_bytes(&buf[p2..body_start]);
            for j in body_start..limit.saturating_sub(1) {
                if crc16.crc() == u16::from_be_bytes([buf[j], buf[j + 1]]) {
                    return Some(s2.saturating_add(u64::from(b2)));
                }
                crc16.process_buf_bytes(&[buf[j]]);
            }
        }
        if start == 0 {
            break;
        }
    }
    None
}

fn alac_bits(params: &symphonia::core::codecs::audio::AudioCodecParameters) -> Option<u32> {
    if params.codec != codec::CODEC_ID_ALAC {
        return None;
    }
    let mut cookie: &[u8] = params.extra_data.as_deref()?;
    if cookie.len() >= 12 && &cookie[4..8] == b"frma" {
        cookie = &cookie[12..];
    }
    if cookie.len() >= 12 && &cookie[4..8] == b"alac" {
        cookie = &cookie[12..];
    }
    cookie.get(5).copied().filter(|&b| b > 0).map(u32::from)
}

fn default_bits(id: symphonia::core::codecs::audio::AudioCodecId) -> Option<u32> {
    Some(match id {
        codec::CODEC_ID_PCM_S16LE | codec::CODEC_ID_PCM_S16BE => 16,
        codec::CODEC_ID_PCM_S24LE | codec::CODEC_ID_PCM_S24BE => 24,
        codec::CODEC_ID_PCM_S32LE | codec::CODEC_ID_PCM_S32BE => 32,
        codec::CODEC_ID_PCM_S8 => 8,
        // Lossy decoders produce float; we carry it as 24-bit PCM.
        codec::CODEC_ID_MP3 | codec::CODEC_ID_AAC | codec::CODEC_ID_VORBIS => 24,
        _ => return None,
    })
}

/// Containers whose audio went through a lossy codec.
pub fn is_lossy_container(container: &str) -> bool {
    matches!(container, "mp3" | "aac" | "vorbis" | "opus")
}

impl TagSet {
    /// Overlay `other` on `self`: set fields present in `other`.
    pub fn merge_from(&mut self, other: TagSet) {
        if other.picture.is_some() {
            self.picture = other.picture;
        }
        self.compilation |= other.compilation;
        macro_rules! take {
            ($($f:ident),*) => { $( if other.$f.is_some() { self.$f = other.$f; } )* };
        }
        take!(
            title,
            album_artist,
            album,
            track_no,
            disc_no,
            total_discs,
            year,
            recording_mbid,
            release_mbid,
            release_group_mbid,
            isrc,
            upc,
            acoustid,
            replaygain_track_gain_db,
            replaygain_album_gain_db,
            lyrics
        );
        if !other.genres.is_empty() {
            self.genres = other.genres;
        }
        if !other.artists.is_empty() {
            self.artists = other.artists;
        }
        if !other.artist_mbids.is_empty() {
            self.artist_mbids = other.artist_mbids;
        }
        if !other.artist_list.is_empty() {
            self.artist_list = other.artist_list;
        }
    }

    fn set_mbid(slot: &mut Option<Mbid>, value: &str, what: &str) {
        match Mbid::parse(value) {
            Ok(m) => *slot = Some(m),
            Err(_) => tracing::warn!("ignoring invalid {what} MBID {value:?}"),
        }
    }

    fn push_artist_mbid(&mut self, value: &str) {
        for part in value.split(['/', ';', ',', '\0']) {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            match Mbid::parse(part) {
                Ok(m) if !self.artist_mbids.contains(&m) => self.artist_mbids.push(m),
                Ok(_) => {}
                Err(_) => tracing::warn!("ignoring invalid artist MBID {part:?}"),
            }
        }
    }

    fn set_isrc(&mut self, value: &str) {
        match Isrc::parse(value) {
            Ok(i) => self.isrc = Some(i),
            Err(_) => tracing::warn!("ignoring invalid ISRC {value:?}"),
        }
    }

    fn set_upc(&mut self, value: &str) {
        match Upc::parse(value) {
            Ok(u) => self.upc = Some(u),
            Err(_) => tracing::warn!("ignoring invalid UPC {value:?}"),
        }
    }

    fn set_year_from(&mut self, value: &str) {
        if let Some(y) = parse_year(value) {
            self.year = Some(y);
        }
    }

    /// Apply one user-defined key/value (Vorbis comment name, iTunes freeform
    /// name without namespace, or ID3 TXXX description), case-insensitive.
    fn apply_named(&mut self, key: &str, value: &str) {
        let k = key.trim().to_ascii_lowercase().replace([' ', '_', '-'], "");
        match k.as_str() {
            "musicbrainzrecordingid" => Self::set_mbid(&mut self.recording_mbid, value, "recording"),
            // Picard's historical name for the recording id.
            "musicbrainztrackid" => {
                if self.recording_mbid.is_none() {
                    Self::set_mbid(&mut self.recording_mbid, value, "recording");
                }
            }
            "musicbrainzalbumid" => Self::set_mbid(&mut self.release_mbid, value, "release"),
            "musicbrainzreleasegroupid" => {
                Self::set_mbid(&mut self.release_group_mbid, value, "release group")
            }
            "musicbrainzartistid" => self.push_artist_mbid(value),
            "compilation" | "tcmp" | "cpil" => {
                let v = value.trim();
                self.compilation |= v == "1" || v.eq_ignore_ascii_case("true");
            }
            // Picard writes the primary type and secondary types, e.g. "album; compilation".
            "releasetype" | "musicbrainzalbumtype" | "musicbrainzreleasetype" => {
                self.compilation |= value.to_ascii_lowercase().contains("compilation");
            }
            "artists" => {
                for a in value.split(['\0', ';']) {
                    let a = a.trim();
                    if !a.is_empty() && !self.artist_list.iter().any(|x| x == a) {
                        self.artist_list.push(a.to_string());
                    }
                }
            }
            "isrc" => self.set_isrc(value),
            "barcode" | "upc" => self.set_upc(value),
            "acoustidid" => self.acoustid = Some(value.trim().to_string()),
            "replaygaintrackgain" => self.replaygain_track_gain_db = parse_gain(value),
            "replaygainalbumgain" => self.replaygain_album_gain_db = parse_gain(value),
            "lyrics" | "unsyncedlyrics" | "unsynced lyrics" | "©lyr" if !value.trim().is_empty() => {
                self.lyrics = Some(value.to_string());
            }
            _ => {}
        }
    }
}

fn parse_gain(value: &str) -> Option<f32> {
    value
        .trim()
        .trim_end_matches("dB")
        .trim_end_matches("DB")
        .trim()
        .parse()
        .ok()
}

fn parse_year(value: &str) -> Option<i32> {
    let digits: String = value.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.len() == 4 {
        digits.parse().ok()
    } else {
        None
    }
}

fn raw_string(v: &RawValue) -> Option<String> {
    match v {
        RawValue::String(s) => Some(s.to_string()),
        RawValue::StringList(l) => l.first().cloned(),
        RawValue::UnsignedInt(n) => Some(n.to_string()),
        RawValue::SignedInt(n) => Some(n.to_string()),
        RawValue::Float(f) => Some(f.to_string()),
        _ => None,
    }
}

/// Keep the front cover if there is one, else the first picture seen.
fn merge_visuals(tags: &mut TagSet, visuals: &[symphonia::core::meta::Visual]) {
    use symphonia::core::meta::StandardVisualKey;
    for v in visuals {
        if v.data.is_empty() {
            continue;
        }
        let front = matches!(v.usage, Some(StandardVisualKey::FrontCover));
        if tags.picture.is_none() || front {
            tags.picture = Some(Picture {
                mime: v.media_type.clone().unwrap_or_else(|| "image/jpeg".into()),
                data: v.data.to_vec(),
            });
            if front {
                return;
            }
        }
    }
}

fn merge_symphonia_tags(tags: &mut TagSet, list: &[Tag]) {
    for tag in list {
        if let Some(std) = &tag.std {
            match std {
                StandardTag::TrackTitle(s) => tags.title = Some(s.to_string()),
                StandardTag::Artist(s) => {
                    let s = s.to_string();
                    if !tags.artists.contains(&s) {
                        tags.artists.push(s);
                    }
                }
                StandardTag::AlbumArtist(s) => tags.album_artist = Some(s.to_string()),
                StandardTag::CompilationFlag(b) => tags.compilation |= *b,
                StandardTag::MusicBrainzReleaseType(s) => tags.apply_named("releasetype", s),
                StandardTag::Album(s) => tags.album = Some(s.to_string()),
                StandardTag::TrackNumber(n) => tags.track_no = Some(*n as u32),
                StandardTag::DiscNumber(n) => tags.disc_no = Some(*n as u32),
                StandardTag::DiscTotal(n) => tags.total_discs = Some(*n as u32),
                StandardTag::ReleaseYear(y)
                | StandardTag::RecordingYear(y)
                | StandardTag::OriginalReleaseYear(y) => {
                    if tags.year.is_none() {
                        tags.year = Some(*y as i32);
                    }
                }
                StandardTag::ReleaseDate(s)
                | StandardTag::RecordingDate(s)
                | StandardTag::OriginalReleaseDate(s) => {
                    if tags.year.is_none() {
                        tags.set_year_from(s);
                    }
                }
                StandardTag::MusicBrainzRecordingId(s) => {
                    TagSet::set_mbid(&mut tags.recording_mbid, s, "recording")
                }
                StandardTag::MusicBrainzTrackId(s) => {
                    if tags.recording_mbid.is_none() {
                        TagSet::set_mbid(&mut tags.recording_mbid, s, "recording");
                    }
                }
                StandardTag::MusicBrainzAlbumId(s) => TagSet::set_mbid(&mut tags.release_mbid, s, "release"),
                StandardTag::MusicBrainzReleaseGroupId(s) => {
                    TagSet::set_mbid(&mut tags.release_group_mbid, s, "release group")
                }
                StandardTag::MusicBrainzArtistId(s) => tags.push_artist_mbid(s),
                StandardTag::IdentIsrc(s) => tags.set_isrc(s),
                StandardTag::IdentBarcode(s) | StandardTag::IdentUpc(s) | StandardTag::IdentEanUpn(s) => {
                    tags.set_upc(s)
                }
                StandardTag::AcoustIdId(s) => tags.acoustid = Some(s.to_string()),
                StandardTag::Genre(s) => tags.push_genre(s),
                StandardTag::Lyrics(s) => {
                    if !s.trim().is_empty() {
                        tags.lyrics = Some(s.to_string());
                    }
                }
                StandardTag::ReplayGainTrackGain(s) => tags.replaygain_track_gain_db = parse_gain(s),
                StandardTag::ReplayGainAlbumGain(s) => tags.replaygain_album_gain_db = parse_gain(s),
                _ => {}
            }
            continue;
        }
        // Raw-only tags: ID3 TXXX (key "TXXX" + DESCRIPTION sub-field) and
        // any Vorbis / iTunes key symphonia did not map.
        let Some(value) = raw_string(&tag.raw.value) else {
            continue;
        };
        let key = tag.raw.key.as_str();
        if key.eq_ignore_ascii_case("TXXX") {
            if let Some(desc) = tag
                .raw
                .sub_fields
                .as_ref()
                .and_then(|sf| sf.iter().find(|f| f.field.eq_ignore_ascii_case("DESCRIPTION")))
                .and_then(|f| raw_string(&f.value))
            {
                tags.apply_named(&desc, &value);
            }
        } else {
            let key = key.rsplit(':').next().unwrap_or(key);
            tags.apply_named(key, &value);
        }
    }
}

/// Build a [`TagSet`] from an ID3v2 tag (DSF, DFF, WAV, AIFF).
pub fn from_id3(t: &id3::Tag) -> TagSet {
    use id3::TagLike;
    let mut tags = TagSet {
        title: t.title().map(str::to_string),
        artists: t
            .artists()
            .map(|v| v.into_iter().map(str::to_string).collect())
            .unwrap_or_default(),
        album_artist: t.album_artist().map(str::to_string),
        album: t.album().map(str::to_string),
        track_no: t.track(),
        disc_no: t.disc(),
        total_discs: t.total_discs(),
        year: t
            .year()
            .or_else(|| t.date_recorded().map(|d| d.year))
            .or_else(|| t.date_released().map(|d| d.year))
            .or_else(|| t.original_date_released().map(|d| d.year)),
        ..TagSet::default()
    };
    if let Some(isrc) = t.text_for_frame_id("TSRC") {
        tags.set_isrc(isrc);
    }
    if let Some(v) = t.text_for_frame_id("TCMP") {
        tags.apply_named("tcmp", v);
    }
    if let Some(g) = t.genre_parsed() {
        tags.push_genre(&g);
    }
    for et in t.extended_texts() {
        tags.apply_named(&et.description, &et.value);
    }
    if let Some(l) = t.lyrics().find(|l| !l.text.trim().is_empty()) {
        tags.lyrics = Some(l.text.clone());
    }
    for pic in t.pictures() {
        if pic.data.is_empty() {
            continue;
        }
        let front = pic.picture_type == id3::frame::PictureType::CoverFront;
        if tags.picture.is_none() || front {
            tags.picture = Some(Picture {
                mime: pic.mime_type.clone(),
                data: pic.data.clone(),
            });
            if front {
                break;
            }
        }
    }
    tags
}

#[cfg(test)]
mod tests {
    use super::*;
    use id3::TagLike;

    const MB: &str = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    const MB2: &str = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";

    fn write_wav(path: &Path, bits: u16, frames: u32) {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 44_100,
            bits_per_sample: bits,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(path, spec).unwrap();
        for i in 0..frames {
            let v = ((i % 100) as i32 - 50) * 100;
            if bits == 16 {
                w.write_sample(v as i16).unwrap();
                w.write_sample(-v as i16).unwrap();
            } else {
                w.write_sample(v).unwrap();
                w.write_sample(-v).unwrap();
            }
        }
        w.finalize().unwrap();
    }

    fn full_id3() -> id3::Tag {
        let mut t = id3::Tag::new();
        t.set_title("Get Lucky");
        t.set_artist("Daft Punk");
        t.set_album_artist("Daft Punk");
        t.set_album("Random Access Memories");
        t.set_track(8);
        t.set_disc(1);
        t.set_total_discs(1);
        t.set_year(2013);
        t.set_text("TSRC", "USQX91300108");
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Track Id".into(),
            value: MB.into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Album Id".into(),
            value: MB2.into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Release Group Id".into(),
            value: MB2.into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Artist Id".into(),
            value: MB2.into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "BARCODE".into(),
            value: "888837168618".into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "Acoustid Id".into(),
            value: "acoustid-xyz".into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "REPLAYGAIN_TRACK_GAIN".into(),
            value: "-7.35 dB".into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "REPLAYGAIN_ALBUM_GAIN".into(),
            value: "-6.10 dB".into(),
        });
        t
    }

    fn assert_full(tags: &TagSet) {
        assert_eq!(tags.title.as_deref(), Some("Get Lucky"));
        assert_eq!(tags.artists, vec!["Daft Punk".to_string()]);
        assert_eq!(tags.album.as_deref(), Some("Random Access Memories"));
        assert_eq!(tags.album_artist.as_deref(), Some("Daft Punk"));
        assert_eq!(tags.track_no, Some(8));
        assert_eq!(tags.disc_no, Some(1));
        assert_eq!(tags.total_discs, Some(1));
        assert_eq!(tags.year, Some(2013));
        assert_eq!(tags.recording_mbid, Some(Mbid::parse(MB).unwrap()));
        assert_eq!(tags.release_mbid, Some(Mbid::parse(MB2).unwrap()));
        assert_eq!(tags.release_group_mbid, Some(Mbid::parse(MB2).unwrap()));
        assert_eq!(tags.artist_mbids, vec![Mbid::parse(MB2).unwrap()]);
        assert_eq!(tags.isrc, Some(Isrc::parse("USQX91300108").unwrap()));
        assert_eq!(tags.upc, Some(Upc::parse("888837168618").unwrap()));
        assert_eq!(tags.acoustid.as_deref(), Some("acoustid-xyz"));
        assert_eq!(tags.replaygain_track_gain_db, Some(-7.35));
        assert_eq!(tags.replaygain_album_gain_db, Some(-6.10));
    }

    #[test]
    fn wav_with_id3_chunk() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("t.wav");
        write_wav(&p, 24, 4410);
        full_id3().write_to_path(&p, id3::Version::Id3v24).unwrap();
        let (probe, tags) = probe_and_read(&p).unwrap();
        assert_eq!(probe.container, "wav");
        assert_eq!(probe.format, AudioFormat::pcm(44_100, 24, 2));
        assert_eq!(probe.duration_ms, Some(100));
        assert_full(&tags);
    }

    #[test]
    fn wav_16_without_tags() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("plain.wav");
        write_wav(&p, 16, 441);
        let (probe, tags) = probe_and_read(&p).unwrap();
        assert_eq!(probe.format, AudioFormat::pcm(44_100, 16, 2));
        assert_eq!(probe.duration_ms, Some(10));
        assert_eq!(tags, TagSet::default());
    }

    #[test]
    fn dsf_and_dff_with_id3() {
        let dir = tempfile::tempdir().unwrap();
        let mut id3_bytes = Vec::new();
        full_id3().write_to(&mut id3_bytes, id3::Version::Id3v24).unwrap();
        let data = vec![0x55u8; 4096 * 2 * 2];
        let dsf = dir.path().join("t.dsf");
        std::fs::write(&dsf, dsd::synth::dsf(2_822_400, 2, 4096, &data, Some(&id3_bytes))).unwrap();
        let (probe, tags) = probe_and_read(&dsf).unwrap();
        assert_eq!(probe.container, "dsf");
        assert_eq!(probe.format, AudioFormat::dsd(2_822_400, 2));
        assert_full(&tags);

        let dff = dir.path().join("t.dff");
        std::fs::write(&dff, dsd::synth::dff(11_289_600, 2, &data, Some(&id3_bytes))).unwrap();
        let (probe, tags) = probe_and_read(&dff).unwrap();
        assert_eq!(probe.container, "dff");
        assert_eq!(probe.format, AudioFormat::dsd(11_289_600, 2));
        assert_full(&tags);
    }

    #[test]
    fn invalid_ids_are_dropped() {
        let mut t = id3::Tag::new();
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Track Id".into(),
            value: "not-a-uuid".into(),
        });
        t.set_text("TSRC", "bad");
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Recording Id".into(),
            value: MB.into(),
        });
        let tags = from_id3(&t);
        assert_eq!(tags.recording_mbid, Some(Mbid::parse(MB).unwrap()));
        assert!(tags.isrc.is_none());
    }

    #[test]
    fn recording_id_beats_track_id() {
        let mut t = id3::Tag::new();
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Track Id".into(),
            value: MB2.into(),
        });
        t.add_frame(id3::frame::ExtendedText {
            description: "MusicBrainz Recording Id".into(),
            value: MB.into(),
        });
        assert_eq!(from_id3(&t).recording_mbid, Some(Mbid::parse(MB).unwrap()));
    }

    #[test]
    fn unsupported_extension() {
        assert!(matches!(
            probe_and_read(Path::new("/x/y.wma")),
            Err(LibraryError::Unsupported(_))
        ));
        assert!(is_supported(Path::new("a.FLAC")));
        assert!(!is_supported(Path::new("a.txt")));
    }

    #[test]
    fn year_and_gain_parsing() {
        assert_eq!(parse_year("2013-05-17"), Some(2013));
        assert_eq!(parse_year("13"), None);
        assert_eq!(parse_gain("-7.35 dB"), Some(-7.35));
        assert_eq!(parse_gain("+1.0dB"), Some(1.0));
        assert_eq!(parse_gain("x"), None);
    }

    fn zero_flac_total_samples(flac: &mut [u8]) {
        assert_eq!(&flac[..4], b"fLaC");
        // STREAMINFO starts at offset 8; total_samples is the low 36 bits of bytes 10..18 (file 18..26).
        flac[8 + 13] &= 0xF0;
        flac[8 + 14..8 + 18].fill(0);
    }

    struct MemRemote(std::io::Cursor<Vec<u8>>);
    impl Read for MemRemote {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.0.read(buf)
        }
    }
    impl Seek for MemRemote {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.0.seek(pos)
        }
    }
    impl RemoteRead for MemRemote {
        fn byte_len(&self) -> Option<u64> {
            Some(self.0.get_ref().len() as u64)
        }
    }

    #[test]
    fn flac_without_total_samples_works_out_duration() {
        let dir = tempfile::tempdir().unwrap();
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/ietf-60-mono-audio.flac");
        let (orig_probe, _) = probe_and_read(&src).unwrap();
        let orig_ms = orig_probe.duration_ms.expect("fixture has duration");

        let mut bytes = std::fs::read(&src).unwrap();
        zero_flac_total_samples(&mut bytes);
        let no_total = dir.path().join("no-total.flac");
        std::fs::write(&no_total, &bytes).unwrap();
        let (probe, _) = probe_and_read(&no_total).unwrap();
        assert_eq!(probe.duration_ms, Some(orig_ms));

        // RemoteRead path uses the same tail check
        let (remote_probe, _) = probe_and_read_from(Path::new("remote.flac"), &|| {
            Ok(Box::new(MemRemote(std::io::Cursor::new(bytes.clone()))))
        })
        .unwrap();
        assert_eq!(remote_probe.duration_ms, Some(orig_ms));

        // Trailing ID3v1 tag still works out the exact length
        let mut with_id3 = bytes.clone();
        with_id3.extend_from_slice(b"TAG");
        with_id3.extend_from_slice(&[0u8; 125]);
        let id3_path = dir.path().join("with-id3v1.flac");
        std::fs::write(&id3_path, &with_id3).unwrap();
        assert_eq!(probe_and_read(&id3_path).unwrap().0.duration_ms, Some(orig_ms));

        // Arbitrary trailing tag bytes (e.g. APEv2/padding) still match via chained frames
        let mut with_tail = bytes;
        with_tail.extend_from_slice(b"APETAGEXtrailing-junk-after-last-frame");
        let tail_path = dir.path().join("with-tail.flac");
        std::fs::write(&tail_path, &with_tail).unwrap();
        assert_eq!(probe_and_read(&tail_path).unwrap().0.duration_ms, Some(orig_ms));
    }

    fn mp4_box(typ: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let len = (8 + payload.len()) as u32;
        let mut out = Vec::with_capacity(len as usize);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(typ);
        out.extend_from_slice(payload);
        out
    }

    fn mp4_fullbox(typ: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
        let mut payload = Vec::with_capacity(4 + body.len());
        payload.push(version);
        payload.extend_from_slice(&flags.to_be_bytes()[1..]);
        payload.extend_from_slice(body);
        mp4_box(typ, &payload)
    }

    fn build_fragmented_alac_mp4(with_fragments: bool) -> Vec<u8> {
        build_fragmented_alac_mp4_as(with_fragments, 0, 40, false)
    }

    /// `first_ts`: where its first fragment starts; `mdat`: each fragment's bytes; `sidx`: each
    /// fragment has an index of its own in front, which names that fragment's length alone.
    fn build_fragmented_alac_mp4_as(with_fragments: bool, first_ts: u64, mdat: usize, sidx: bool) -> Vec<u8> {
        let mut ftyp_payload = Vec::new();
        ftyp_payload.extend_from_slice(b"isom");
        ftyp_payload.extend_from_slice(&512u32.to_be_bytes());
        ftyp_payload.extend_from_slice(b"isomiso5");
        let ftyp = mp4_box(b"ftyp", &ftyp_payload);

        // mvhd (v0): creation(4) mod(4) timescale(4) duration(4=0) rate(4) vol(2) res(10) matrix(36) predef(24) next_tid(4)
        let mut mvhd_body = vec![0u8; 96];
        mvhd_body[8..12].copy_from_slice(&44_100u32.to_be_bytes());
        mvhd_body[16..20].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        mvhd_body[20..22].copy_from_slice(&0x0100u16.to_be_bytes());
        mvhd_body[92..96].copy_from_slice(&2u32.to_be_bytes());
        let mvhd = mp4_fullbox(b"mvhd", 0, 0, &mvhd_body);

        // tkhd (v0): creation(4) mod(4) track_id(4=1) res(4) dur(4=0) res(8) layer(2) alt(2) vol(2) res(2) matrix(36) w(4) h(4)
        let mut tkhd_body = vec![0u8; 80];
        tkhd_body[8..12].copy_from_slice(&1u32.to_be_bytes());
        let tkhd = mp4_fullbox(b"tkhd", 0, 7, &tkhd_body);

        // mdhd (v0): creation(4) mod(4) timescale(4=44100) duration(4=0) lang(2) predef(2)
        let mut mdhd_body = vec![0u8; 20];
        mdhd_body[8..12].copy_from_slice(&44_100u32.to_be_bytes());
        let mdhd = mp4_fullbox(b"mdhd", 0, 0, &mdhd_body);

        // hdlr
        let mut hdlr_body = vec![0u8; 20];
        hdlr_body[4..8].copy_from_slice(b"soun");
        let hdlr = mp4_fullbox(b"hdlr", 0, 0, &hdlr_body);

        // ALAC SampleEntry inside stsd (36-byte AudioSampleEntry + 36-byte alac magic cookie box)
        let mut alac_box_body = vec![0u8; 24];
        alac_box_body[0..4].copy_from_slice(&4096u32.to_be_bytes()); // frameLength
        alac_box_body[5] = 16; // bitDepth
        alac_box_body[9] = 2; // numChannels
        alac_box_body[20..24].copy_from_slice(&44_100u32.to_be_bytes()); // sampleRate
        let alac_cfg = mp4_fullbox(b"alac", 0, 0, &alac_box_body);

        let mut alac_entry_payload = vec![0u8; 28];
        alac_entry_payload[6..8].copy_from_slice(&1u16.to_be_bytes()); // data_ref_index
        alac_entry_payload[16..18].copy_from_slice(&2u16.to_be_bytes()); // channelcount
        alac_entry_payload[18..20].copy_from_slice(&16u16.to_be_bytes()); // samplesize
        alac_entry_payload[24..26].copy_from_slice(&44_100u16.to_be_bytes()); // samplerate hi
        alac_entry_payload.extend_from_slice(&alac_cfg);
        let alac_entry = mp4_box(b"alac", &alac_entry_payload);

        let mut stsd_body = Vec::new();
        stsd_body.extend_from_slice(&1u32.to_be_bytes());
        stsd_body.extend_from_slice(&alac_entry);
        let stsd = mp4_fullbox(b"stsd", 0, 0, &stsd_body);

        let empty_tbl = mp4_fullbox(b"stts", 0, 0, &0u32.to_be_bytes());
        let stsc = mp4_fullbox(b"stsc", 0, 0, &0u32.to_be_bytes());
        let stsz = mp4_fullbox(b"stsz", 0, 0, &[0u8; 8]);
        let stco = mp4_fullbox(b"stco", 0, 0, &0u32.to_be_bytes());
        let mut stbl_payload = Vec::new();
        stbl_payload.extend_from_slice(&stsd);
        stbl_payload.extend_from_slice(&empty_tbl);
        stbl_payload.extend_from_slice(&stsc);
        stbl_payload.extend_from_slice(&stsz);
        stbl_payload.extend_from_slice(&stco);
        let stbl = mp4_box(b"stbl", &stbl_payload);
        let smhd = mp4_fullbox(b"smhd", 0, 0, &[0u8; 4]);
        let dinf = mp4_box(b"dinf", &mp4_fullbox(b"dref", 0, 0, &0u32.to_be_bytes()));
        let minf = mp4_box(b"minf", &[smhd, dinf, stbl].concat());
        let mdia = mp4_box(b"mdia", &[mdhd, hdlr, minf].concat());
        let trak = mp4_box(b"trak", &[tkhd, mdia].concat());

        // mvex/trex: track_id=1, def_sample_desc=1, def_dur=4410, def_size=4, def_flags=0
        let mut trex_body = Vec::new();
        trex_body.extend_from_slice(&1u32.to_be_bytes());
        trex_body.extend_from_slice(&1u32.to_be_bytes());
        trex_body.extend_from_slice(&4410u32.to_be_bytes());
        trex_body.extend_from_slice(&4u32.to_be_bytes());
        trex_body.extend_from_slice(&0u32.to_be_bytes());
        let mvex = mp4_box(b"mvex", &mp4_fullbox(b"trex", 0, 0, &trex_body));
        let moov = mp4_box(b"moov", &[mvhd, trak, mvex].concat());

        let mut out = [ftyp, moov].concat();
        if !with_fragments {
            return out;
        }

        // Fragment 1: 10 samples * default 4410 = 44100 ticks (1000 ms), tfdt=0
        // Fragment 2: 5 samples with explicit durations [8820; 5] = 44100 ticks (1000 ms), tfdt=44100 -> total 2000 ms
        for (seq, base_ts, explicit) in [(1u32, 0u64, false), (2u32, 44_100u64, true)] {
            let mfhd = mp4_fullbox(b"mfhd", 0, 0, &seq.to_be_bytes());
            let tfhd = mp4_fullbox(b"tfhd", 0, 0, &1u32.to_be_bytes());
            let tfdt = mp4_fullbox(b"tfdt", 1, 0, &(first_ts + base_ts).to_be_bytes());
            let trun = if !explicit {
                mp4_fullbox(b"trun", 0, 0, &10u32.to_be_bytes())
            } else {
                let mut body = Vec::new();
                body.extend_from_slice(&5u32.to_be_bytes());
                for _ in 0..5 {
                    body.extend_from_slice(&8820u32.to_be_bytes());
                }
                mp4_fullbox(b"trun", 0, 0x100, &body)
            };
            let traf = mp4_box(b"traf", &[tfhd, tfdt, trun].concat());
            let moof = mp4_box(b"moof", &[mfhd, traf].concat());
            let mdat = mp4_box(b"mdat", &vec![0u8; mdat]);
            if sidx {
                let words = [1u32, 44_100, 0, 0, 1, (moof.len() + mdat.len()) as u32, 44_100, 0];
                let body: Vec<u8> = words.into_iter().flat_map(u32::to_be_bytes).collect();
                out.extend_from_slice(&mp4_fullbox(b"sidx", 0, 0, &body));
            }
            out.extend_from_slice(&moof);
            out.extend_from_slice(&mdat);
        }
        out
    }

    #[test]
    fn fragmented_mp4_without_mdhd_or_sidx_computes_duration_from_fragments() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = build_fragmented_alac_mp4(true);
        let p = dir.path().join("frag.m4a");
        std::fs::write(&p, &bytes).unwrap();
        let (probe, _) = probe_and_read(&p).unwrap();
        assert_eq!(probe.container, "alac");
        assert_eq!(probe.duration_ms, Some(2000));

        let (remote_probe, _) = probe_and_read_from(Path::new("frag.m4a"), &|| {
            Ok(Box::new(MemRemote(std::io::Cursor::new(bytes.clone()))))
        })
        .unwrap();
        assert_eq!(remote_probe.duration_ms, Some(2000));

        // Fragmented MP4 with no fragments never answers Some(0)
        let empty = dir.path().join("empty.m4a");
        std::fs::write(&empty, build_fragmented_alac_mp4(false)).unwrap();
        assert_eq!(probe_and_read(&empty).unwrap().0.duration_ms, None);

        // Malformed 64-bit box whose size overflows pos + size stops cleanly without panic or loop
        let mut bad64 = build_fragmented_alac_mp4(false);
        bad64.extend_from_slice(&mp4_box(b"mdat", &[]));
        let offset = bad64.len() as u64;
        bad64.extend_from_slice(&1u32.to_be_bytes());
        bad64.extend_from_slice(b"free");
        bad64.extend_from_slice(&(u64::MAX - offset + 1).to_be_bytes());
        let bad_path = dir.path().join("overflow64.m4a");
        std::fs::write(&bad_path, bad64).unwrap();
        assert_eq!(probe_and_read(&bad_path).unwrap().0.duration_ms, None);
    }

    fn probe_bytes(dir: &Path, name: &str, bytes: &[u8]) -> Option<u64> {
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        probe_and_read(&p).unwrap().0.duration_ms
    }

    fn probe_remote(name: &str, bytes: &[u8]) -> Option<u64> {
        probe_and_read_from(Path::new(name), &|| {
            Ok(Box::new(MemRemote(std::io::Cursor::new(bytes.to_vec()))))
        })
        .unwrap()
        .0
        .duration_ms
    }

    #[test]
    fn fragments_cut_out_of_a_stream_count_from_their_first_one() {
        let dir = tempfile::tempdir().unwrap();
        // (cut out of a stream that had run for five hours)
        let cut = build_fragmented_alac_mp4_as(true, 5 * 3600 * 44_100, 40, false);
        assert_eq!(probe_bytes(dir.path(), "cut.m4a", &cut), Some(2000));
        assert_eq!(probe_remote("cut.m4a", &cut), Some(2000));
    }

    #[test]
    fn a_hole_between_fragments_is_no_sound_and_a_broken_file_has_no_length() {
        let dir = tempfile::tempdir().unwrap();
        let whole = build_fragmented_alac_mp4_as(true, 0, 40, false);
        // (the second fragment an hour later on the file's clock)
        let mut hole = whole.clone();
        let at = hole.windows(4).rposition(|w| w == b"tfdt").unwrap();
        hole[at + 8..at + 16].copy_from_slice(&(3600u64 * 44_100).to_be_bytes());
        assert_eq!(probe_bytes(dir.path(), "hole.m4a", &hole), Some(2000));
        // (a box smaller than its own header)
        let mut broken = whole;
        broken.extend_from_slice(&[0, 0, 0, 4, b'f', b'r', b'e', b'e', 0, 0, 0, 0]);
        assert_eq!(probe_bytes(dir.path(), "broken.m4a", &broken), None);
    }

    #[test]
    fn a_fragment_cut_off_by_the_end_of_the_file_is_not_counted() {
        let dir = tempfile::tempdir().unwrap();
        let mut bytes = build_fragmented_alac_mp4_as(true, 0, 4000, false);
        assert_eq!(probe_bytes(dir.path(), "whole.m4a", &bytes), Some(2000));
        bytes.truncate(bytes.len() - 3000);
        assert_eq!(probe_bytes(dir.path(), "cut-off.m4a", &bytes), Some(1000));
    }

    #[test]
    fn an_index_in_front_of_each_fragment_is_not_the_files_length() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = build_fragmented_alac_mp4_as(true, 0, 40, true);
        assert_eq!(probe_bytes(dir.path(), "sidx.m4a", &bytes), Some(2000));
    }

    /// A share that stops answering from `fails_at` on.
    struct FailingRemote(std::io::Cursor<Vec<u8>>, u64);
    impl Read for FailingRemote {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let left = self.1.saturating_sub(self.0.position());
            if left == 0 {
                return Err(std::io::Error::other("429 Too Many Requests"));
            }
            let n = buf.len().min(left as usize);
            self.0.read(&mut buf[..n])
        }
    }
    impl Seek for FailingRemote {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.0.seek(pos)
        }
    }
    impl RemoteRead for FailingRemote {
        fn byte_len(&self) -> Option<u64> {
            Some(self.0.get_ref().len() as u64)
        }
    }

    #[test]
    fn a_file_that_cannot_be_read_to_its_end_has_no_length() {
        let bytes = build_fragmented_alac_mp4_as(true, 0, 400_000, false);
        assert_eq!(probe_remote("whole.m4a", &bytes), Some(2000));
        let probe = |fails_at: u64| {
            probe_and_read_from(Path::new("part.m4a"), &|| {
                Ok(Box::new(FailingRemote(
                    std::io::Cursor::new(bytes.clone()),
                    fails_at,
                )))
            })
            .unwrap()
            .0
            .duration_ms
        };
        // (the first fragment was read, the second one's request is refused: not 1 s)
        assert_eq!(probe(300_000), None);
    }

    /// The fixture FLAC without its length, its frames' places and their first samples.
    fn flac_frames() -> (Vec<u8>, FlacStreamInfo, Vec<(usize, u64)>, u64) {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/ietf-60-mono-audio.flac");
        let mut bytes = std::fs::read(src).unwrap();
        let si = FlacStreamInfo::parse(&bytes[8..42]).unwrap();
        let total = u64::from_be_bytes(bytes[18..26].try_into().unwrap()) & 0xF_FFFF_FFFF;
        zero_flac_total_samples(&mut bytes);
        let mut frames: Vec<(usize, u64)> = Vec::new();
        for i in 42..bytes.len() {
            if let Some((_, start, _)) = parse_flac_frame_header(&bytes[i..], &si) {
                if start == frames.last().map_or(0, |f| f.1 + u64::from(si.min_block)) {
                    frames.push((i, start));
                }
            }
        }
        assert!(
            frames.len() > 4 && total > 0,
            "{} frames of {total}",
            frames.len()
        );
        (bytes, si, frames, total)
    }

    fn flac_tail_end_of(bytes: &[u8], _si: &FlacStreamInfo) -> Option<u64> {
        let src = std::io::Cursor::new(bytes.to_vec());
        let mut mss = MediaSourceStream::new(Box::new(src), Default::default());
        flac_tail_end(&mut mss, Some(&bytes[8..42]))
    }

    #[test]
    fn a_flac_cut_out_of_a_longer_one_counts_from_its_first_frame() {
        let dir = tempfile::tempdir().unwrap();
        let (bytes, si, frames, total) = flac_frames();
        let (at, start) = frames[2];
        let mut cut = bytes[..frames[0].0].to_vec();
        cut.extend_from_slice(&bytes[at..]);
        let want = (total - start) * 1000 / u64::from(si.rate);
        assert_eq!(probe_bytes(dir.path(), "cut.flac", &cut), Some(want));
        // (its last frame far from the end, behind junk: added up from its packets, the same way)
        cut.resize(cut.len() + (5 << 20), 0);
        assert!(flac_tail_end_of(&cut, &si).is_none(), "the tail doesn't tell");
        let got = probe_bytes(dir.path(), "cut-junk.flac", &cut).unwrap();
        let block = u64::from(si.max_block) * 1000 / u64::from(si.rate) + 1;
        assert!(got <= want && got + block >= want, "{got}, not {want}");
    }

    #[test]
    fn a_flac_made_of_false_frame_headers_ends_soon() {
        let (bytes, si, frames, _) = flac_frames();
        // Real frame headers one after the other whose frames never add up, thousands of them
        let (at, _) = frames[1];
        let (hlen, ..) = parse_flac_frame_header(&bytes[at..], &si).unwrap();
        let mut file = bytes[..at].to_vec();
        for n in 1..15_000u32 {
            let mut h = bytes[at..at + 4].to_vec();
            let mut utf8 = [0u8; 4];
            h.extend_from_slice(char::from_u32(n).unwrap().encode_utf8(&mut utf8).as_bytes());
            h.extend_from_slice(&bytes[at + 5..at + hlen - 1]);
            let mut crc = Crc8Ccitt::new(0);
            crc.process_buf_bytes(&h);
            h.push(crc.crc());
            assert!(parse_flac_frame_header(&h, &si).is_some());
            h.resize(130, 0x55);
            file.extend_from_slice(&h);
        }
        let began = std::time::Instant::now();
        assert_eq!(probe_remote("false.flac", &file), None);
        assert!(began.elapsed().as_secs() < 30, "{:?}", began.elapsed());
    }

    #[test]
    fn a_remote_file_is_never_read_whole_for_its_length() {
        struct Counted(
            std::io::Cursor<Vec<u8>>,
            std::sync::Arc<std::sync::atomic::AtomicUsize>,
        );
        impl Read for Counted {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = self.0.read(buf)?;
                self.1.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
                Ok(n)
            }
        }
        impl Seek for Counted {
            fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
                self.0.seek(pos)
            }
        }
        impl RemoteRead for Counted {
            fn byte_len(&self) -> Option<u64> {
                Some(self.0.get_ref().len() as u64)
            }
        }
        // A WAV written to a pipe: its sizes were never filled in
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("piped.wav");
        write_wav(&p, 16, 44_100 * 60);
        let mut wav = std::fs::read(&p).unwrap();
        let data = wav.windows(4).position(|w| w == b"data").unwrap();
        wav[4..8].fill(0xFF);
        wav[data + 4..data + 8].fill(0xFF);
        let read = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (probe, _) = probe_and_read_from(Path::new("piped.wav"), &|| {
            Ok(Box::new(Counted(std::io::Cursor::new(wav.clone()), read.clone())))
        })
        .unwrap();
        assert_eq!(probe.duration_ms, None);
        let read = read.load(std::sync::atomic::Ordering::Relaxed);
        assert!(read < wav.len() / 4, "{read} of {} bytes", wav.len());
        // (on this machine's own disk it is read through)
        let local = probe_bytes(dir.path(), "piped-here.wav", &wav).unwrap();
        assert!((59_900..=60_100).contains(&local), "{local}");
    }

    #[test]
    fn submillisecond_sound_is_not_zero_and_empty_is_none() {
        let dir = tempfile::tempdir().unwrap();
        let tiny = dir.path().join("tiny.wav");
        write_wav(&tiny, 16, 10); // 10 samples at 44.1 kHz < 1 ms
        assert_eq!(probe_and_read(&tiny).unwrap().0.duration_ms, Some(1));

        let empty = dir.path().join("empty.wav");
        write_wav(&empty, 16, 0);
        assert_eq!(probe_and_read(&empty).unwrap().0.duration_ms, None);
    }
}
