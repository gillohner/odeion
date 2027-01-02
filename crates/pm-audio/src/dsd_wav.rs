//! A DSD file read as a WAV file, for players the node does not drive and that can't read DSD
//! (a browser, the app's own player, Subsonic apps): 24 bit at 88.2 kHz, less than the file itself
//! takes.
//!
//! The WAV file is never written anywhere. Its length is known from the DSD file's, and any part
//! of it is converted when it is asked for, with the same bytes whether a player reads from the
//! start or jumps there ([`DsdToPcm::run_up_frames`]): byte ranges, and so seeking, work as on a
//! stored file.

use crate::dsd::DsdReader;
use crate::dsd_pcm::DsdToPcm;
use crate::error::AudioError;
use pm_model::{AudioFormat, Samples};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// The rate it converts to: beyond what people hear and most players keep, half the size of 176.4.
const RATE: u32 = 88_200;
const BYTES_PER_SAMPLE: u64 = 3;
const HEADER: u64 = 44;

pub struct DsdWav {
    reader: DsdReader,
    convert: DsdToPcm,
    format: AudioFormat,
    header: Vec<u8>,
    frames: u64,
    /// The place in the WAV file the next read is from.
    at: u64,
    /// Converted bytes from `at` on, from `taken` in the buffer.
    ready: Vec<u8>,
    taken: usize,
    /// The converter stands at `at`, after `ready`; else it is set there first.
    running: bool,
    /// Converted frames still to leave out: the converter's run-up.
    skip: u64,
}

impl DsdWav {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, AudioError> {
        let reader = DsdReader::open(path)?;
        let from = reader.format();
        let convert =
            DsdToPcm::new(from.rate_hz, RATE, from.channels.into()).map_err(AudioError::Unsupported)?;
        let format = AudioFormat::pcm(RATE, 24, from.channels);
        let frames = convert.frames_for(reader.total_frames());
        let data = frames * BYTES_PER_SAMPLE * u64::from(from.channels);
        Ok(Self {
            header: pm_zones::outputs::wav_header_of(format, data),
            reader,
            convert,
            format,
            frames,
            at: 0,
            ready: Vec::new(),
            taken: 0,
            running: false,
            skip: 0,
        })
    }

    pub fn format(&self) -> AudioFormat {
        self.format
    }

    /// The whole WAV file's length in bytes.
    pub fn len(&self) -> u64 {
        HEADER + self.frames * self.frame_bytes()
    }

    pub fn is_empty(&self) -> bool {
        false
    }

    fn frame_bytes(&self) -> u64 {
        BYTES_PER_SAMPLE * u64::from(self.format.channels)
    }

    /// Set the converter so that it gives the frame `at` is in, and go to its byte.
    fn start(&mut self) -> Result<(), AudioError> {
        let data = self.at - HEADER;
        let frame = data / self.frame_bytes();
        let from = frame.saturating_sub(self.convert.run_up_frames());
        self.reader.seek_frames(from * self.convert.bytes_per_frame())?;
        self.convert.reset();
        self.skip = frame - from;
        self.ready.clear();
        self.running = true;
        self.fill()?;
        self.taken = (data % self.frame_bytes()) as usize;
        Ok(())
    }

    /// Convert the next part into `ready`; it stays empty at the end.
    fn fill(&mut self) -> Result<(), AudioError> {
        self.ready.clear();
        self.taken = 0;
        let ch = usize::from(self.format.channels);
        let mut ended = false;
        while self.ready.is_empty() && !ended {
            let pcm = match self.reader.next_block()? {
                Some(b) => match b.samples {
                    Samples::Dsd(v) => self.convert.push(&v),
                    _ => Vec::new(),
                },
                None => {
                    ended = true;
                    self.convert.finish()
                }
            };
            let drop = self.skip.min((pcm.len() / ch) as u64);
            self.skip -= drop;
            for s in &pcm[drop as usize * ch..] {
                // Rounded, not dithered: the noise left of the bits is above a step of 24 bits
                let v = (s * 8_388_608.0).round().clamp(-8_388_608.0, 8_388_607.0) as i32;
                self.ready
                    .extend_from_slice(&v.to_le_bytes()[..BYTES_PER_SAMPLE as usize]);
            }
        }
        Ok(())
    }
}

impl Read for DsdWav {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let left = self.len().saturating_sub(self.at);
        let want = buf.len().min(left.min(usize::MAX as u64) as usize);
        if want == 0 {
            return Ok(0);
        }
        if self.at < HEADER {
            let from = &self.header[self.at as usize..];
            let n = want.min(from.len());
            buf[..n].copy_from_slice(&from[..n]);
            self.at += n as u64;
            return Ok(n);
        }
        if !self.running {
            self.start().map_err(std::io::Error::other)?;
        }
        if self.taken >= self.ready.len() {
            self.fill().map_err(std::io::Error::other)?;
        }
        if self.ready.is_empty() {
            // The DSD file is shorter than it says: silence for the rest, as a player was told
            buf[..want].fill(0);
            self.at += want as u64;
            return Ok(want);
        }
        let from = &self.ready[self.taken..];
        let n = want.min(from.len());
        buf[..n].copy_from_slice(&from[..n]);
        self.taken += n;
        self.at += n as u64;
        Ok(n)
    }
}

impl Seek for DsdWav {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let at = match to {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(d) => self.at.checked_add_signed(d),
            SeekFrom::End(d) => self.len().checked_add_signed(d),
        }
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        if at != self.at {
            self.at = at;
            self.running = false;
        }
        Ok(at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsd::write::{write_dff, write_dsf};
    use crate::dsd_pcm::synth;

    #[test]
    fn a_dsd_file_reads_as_a_wav_file_from_any_place() {
        let dir = tempfile::tempdir().unwrap();
        let fmt = AudioFormat::dsd(AudioFormat::DSD128_RATE, 2);
        // 0.1 s and a byte: not a whole number of blocks or output frames
        let dsd = synth::sine(fmt.rate_hz, 1000.0, 0.5, 70_561, 2);
        let (dsf, dff) = (dir.path().join("a.dsf"), dir.path().join("a.dff"));
        write_dsf(&dsf, fmt, &dsd, None).unwrap();
        write_dff(&dff, fmt, &dsd, None).unwrap();
        let mut whole = Vec::new();
        let mut wav = DsdWav::open(&dsf).unwrap();
        wav.read_to_end(&mut whole).unwrap();
        assert_eq!(whole.len() as u64, wav.len());
        let mut other = Vec::new();
        DsdWav::open(&dff).unwrap().read_to_end(&mut other).unwrap();
        assert!(whole == other, "a DFF file gives the same");

        // What a WAV reader makes of it
        let read = hound::WavReader::new(std::io::Cursor::new(&whole)).unwrap();
        let spec = read.spec();
        assert_eq!(
            (spec.sample_rate, spec.bits_per_sample, spec.channels),
            (88_200, 24, 2)
        );
        assert_eq!(read.duration(), 8821);
        let samples: Vec<i32> = read.into_samples::<i32>().map(|s| s.unwrap()).collect();
        let peak = samples.iter().map(|s| s.abs()).max().unwrap();
        assert!((peak - 4_194_304).abs() < 20_000, "-6 dBFS, not {peak}");

        // Any range is that part of the whole, in the header, in a frame, at the end
        for (from, n) in [
            (0u64, 50usize),
            (10, 4),
            (44, 6),
            (45, 1000),
            (20_003, 9000),
            (52_960, 600),
        ] {
            let mut part = vec![0u8; n.min(whole.len() - from as usize)];
            wav.seek(SeekFrom::Start(from)).unwrap();
            wav.read_exact(&mut part).unwrap();
            assert!(part == whole[from as usize..][..part.len()], "from {from}");
        }
        assert_eq!(wav.seek(SeekFrom::End(0)).unwrap(), whole.len() as u64);
        assert_eq!(wav.read(&mut [0; 8]).unwrap(), 0);
    }
}
