//! A DSD stream as the file a renderer knows: DSF or DFF, with the sizes a stored file of that
//! length has. Renderers read those sizes literally: Linn's pipeline (ohPipeline `CodecDsdDsf`)
//! takes the padding of a DSF file's last block from them and trips an assertion when they
//! disagree, so a header that only says "long" is not enough.

use pm_model::AudioFormat;

/// The DSD idle pattern, what the end of a file's last block is filled with.
pub const DSD_SILENCE: u8 = 0x69;
/// Bytes per channel in a DSF block; the format allows no other number.
const DSF_BLOCK: usize = 4096;

/// The two containers of plain DSD.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DsdContainer {
    /// Sony's DSF: blocks per channel, the oldest bit lowest.
    Dsf,
    /// Philips' DSDIFF: bytes interleaved, the oldest bit highest, as `pm_model` has them.
    Dff,
}

/// Writes one such file, in pieces as the DSD comes.
pub struct DsdFile {
    container: DsdContainer,
    fmt: AudioFormat,
    /// DSD bytes per channel the file holds.
    frames: u64,
    /// Those still to come.
    left: u64,
    /// Interleaved bytes of a DSF block that is not full yet.
    pending: Vec<u8>,
}

impl DsdFile {
    /// A file of `frames` DSD bytes per channel.
    pub fn new(container: DsdContainer, fmt: AudioFormat, frames: u64) -> Self {
        Self {
            container,
            fmt,
            frames,
            left: frames,
            pending: Vec::new(),
        }
    }

    fn channels(&self) -> usize {
        usize::from(self.fmt.channels.max(1))
    }

    /// The audio's bytes in the file, its padding included.
    fn data(&self) -> u64 {
        let ch = self.channels() as u64;
        match self.container {
            DsdContainer::Dsf => self.frames.div_ceil(DSF_BLOCK as u64) * DSF_BLOCK as u64 * ch,
            DsdContainer::Dff => (self.frames * ch).next_multiple_of(2),
        }
    }

    /// The whole file's length in bytes.
    pub fn len(&self) -> u64 {
        self.header().len() as u64 + self.data()
    }

    pub fn is_empty(&self) -> bool {
        self.frames == 0
    }

    pub fn header(&self) -> Vec<u8> {
        match self.container {
            DsdContainer::Dsf => self.dsf_header(),
            DsdContainer::Dff => self.dff_header(),
        }
    }

    fn dsf_header(&self) -> Vec<u8> {
        let mut h = Vec::with_capacity(92);
        h.extend(b"DSD ");
        // (its own length, the file's, and no tags)
        for n in [28, 92 + self.data(), 0] {
            h.extend(n.to_le_bytes());
        }
        h.extend(b"fmt ");
        h.extend(52u64.to_le_bytes());
        let ch = u32::from(self.fmt.channels);
        // Channel types 1 to 7: mono, stereo, 3.0, quad, 4.0, 5.0, 5.1
        let layout = match ch {
            1..=3 => ch,
            4 => 4,
            5 => 6,
            _ => 7,
        };
        // Version 1, raw DSD, one bit per sample, the oldest bit lowest
        for n in [1, 0, layout, ch, self.fmt.rate_hz, 1] {
            h.extend(n.to_le_bytes());
        }
        h.extend((self.frames * 8).to_le_bytes());
        h.extend((DSF_BLOCK as u32).to_le_bytes());
        h.extend(0u32.to_le_bytes());
        h.extend(b"data");
        h.extend((12 + self.data()).to_le_bytes());
        h
    }

    fn dff_header(&self) -> Vec<u8> {
        let chunk = |id: &[u8; 4], data: &[u8]| {
            let mut c = id.to_vec();
            c.extend((data.len() as u64).to_be_bytes());
            c.extend(data);
            c
        };
        let mut channels = u16::from(self.fmt.channels).to_be_bytes().to_vec();
        match self.fmt.channels {
            2 => channels.extend(b"SLFTSRGT"),
            n => (0..n).for_each(|c| channels.extend(format!("C{c:03}").bytes())),
        }
        // (a count, the words, and a byte to make it even)
        let mut plain = b"DSD \x0e".to_vec();
        plain.extend(b"not compressed\0");
        let prop = [
            b"SND ".to_vec(),
            chunk(b"FS  ", &self.fmt.rate_hz.to_be_bytes()),
            chunk(b"CHNL", &channels),
            chunk(b"CMPR", &plain),
        ]
        .concat();
        let mut inside = b"DSD ".to_vec();
        inside.extend(chunk(b"FVER", &[1, 5, 0, 0]));
        inside.extend(chunk(b"PROP", &prop));
        inside.extend(b"DSD ");
        inside.extend((self.frames * self.channels() as u64).to_be_bytes());
        let mut h = b"FRM8".to_vec();
        h.extend((inside.len() as u64 + self.data()).to_be_bytes());
        h.extend(inside);
        h
    }

    /// The next part of the file from the next DSD bytes (the `pm_model` layout); none while a
    /// DSF block fills. With the last of them comes the end of the file: a DSF's last block
    /// filled up with silence.
    pub fn push(&mut self, dsd: Vec<u8>) -> Vec<u8> {
        let ch = self.channels();
        self.left = self.left.saturating_sub((dsd.len() / ch) as u64);
        if self.container == DsdContainer::Dff {
            return dsd;
        }
        self.pending.extend(dsd);
        if self.left == 0 {
            let full = self.pending.len().next_multiple_of(DSF_BLOCK * ch);
            self.pending.resize(full, DSD_SILENCE);
        }
        let whole = self.pending.len() / (DSF_BLOCK * ch) * (DSF_BLOCK * ch);
        let mut out = Vec::with_capacity(whole);
        for block in self.pending[..whole].chunks(DSF_BLOCK * ch) {
            for c in 0..ch {
                out.extend(block.iter().skip(c).step_by(ch).map(|b| b.reverse_bits()));
            }
        }
        self.pending.drain(..whole);
        out
    }
}
