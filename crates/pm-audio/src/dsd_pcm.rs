//! DSD to PCM: low-pass and decimation in 64-bit float (ADR 0003, ADR 0004).
//!
//! Two linear-phase FIR filters (Kaiser windows, 120 dB stopband), so the output is the
//! DSD signal delayed by nothing: output frame `n` is the signal at `n / out_rate`.
//!
//! 1. From the bit rate (DSD64 to DSD512) to 176.4 kHz. Eight bits are one table look-up, so a
//!    filter of a thousand taps costs about a hundred additions per output sample. DSD64 is flat
//!    to 20 kHz and gone at 50 kHz, where its noise shaping has pushed the noise; DSD128 and above
//!    have that noise an octave higher and are flat to 40 kHz and gone at 80 kHz.
//! 2. For 88.2 and 44.1 kHz another one, flat to 36 or 20 kHz and gone at half the output rate.
//!
//! **Level.** A DSD bit is ±1 and PCM full scale is ±1, with no make-up gain: 0 dB DSD (the
//! Scarlet Book's reference, half of what the bits could say) comes out at -6 dBFS. Its peaks may
//! go 3 dB above that reference, so the +6 dB some players add would clip them; this cannot.
//!
//! **Joins.** A DSD stream cut anywhere is not at rest, so beginning or ending one abruptly
//! clicks. A stream that begins or ends on its own fades over 2 ms; two tracks that follow each
//! other are filtered as the one stream they are ([`DsdToPcm::take_over`]).

use pm_model::AudioFormat;
use std::f64::consts::PI;

/// The DSD idle pattern: as many ones as zeros, nothing audible.
pub const DSD_SILENCE: u8 = 0x69;
/// The rates it converts to, best first: the 44.1 kHz family, where decimation is by whole numbers.
pub const PCM_RATES: [u32; 3] = [176_400, 88_200, 44_100];
/// What the first filter decimates to.
const FIRST_RATE: u32 = PCM_RATES[0];
const STOPBAND_DB: f64 = 120.0;
/// A fade is a 500th of a second.
const FADES_PER_SECOND: u32 = 500;
/// Blocks given out are at least a 20th of a second: a DSF block is 6 ms of DSD128, and outputs
/// that queue a number of blocks would run dry on those.
const BLOCKS_PER_SECOND: u32 = 20;

/// The modified Bessel function I0, for the Kaiser window.
fn bessel_i0(x: f64) -> f64 {
    let (mut sum, mut term, mut k) = (1.0, 1.0, 1.0);
    while term > sum * 1e-17 {
        term *= (x / (2.0 * k)).powi(2);
        sum += term;
        k += 1.0;
    }
    sum
}

/// Taps a Kaiser low-pass needs to go from `pass` to `stop` at `rate` (all in Hz).
fn taps_for(pass: f64, stop: f64, rate: f64) -> usize {
    ((STOPBAND_DB - 7.95) / (2.285 * 2.0 * PI * (stop - pass) / rate)).ceil() as usize + 1
}

/// A low-pass of `n` taps, flat to `pass` and gone at `stop`, with a gain of 1 at DC.
fn low_pass(n: usize, pass: f64, stop: f64, rate: f64) -> Vec<f64> {
    let cutoff = (pass + stop) / rate; // twice the cutoff in cycles per sample
    let beta = 0.1102 * (STOPBAND_DB - 8.7);
    let mid = (n - 1) as f64 / 2.0;
    let mut h: Vec<f64> = (0..n)
        .map(|i| {
            let t = i as f64 - mid;
            let sinc = if t == 0.0 {
                cutoff
            } else {
                (PI * cutoff * t).sin() / (PI * t)
            };
            let r = t / mid;
            sinc * bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt())
        })
        .collect();
    let sum: f64 = h.iter().sum();
    h.iter_mut().for_each(|x| *x /= sum);
    h
}

/// The first filter's taps for a DSD rate: whole bytes on either side of its middle.
fn first_taps(in_rate: u32) -> Vec<f64> {
    let (pass, stop) = if in_rate < AudioFormat::DSD128_RATE {
        (20_000.0, 50_000.0)
    } else {
        (40_000.0, 80_000.0)
    };
    let n = taps_for(pass, stop, in_rate.into()).next_multiple_of(32);
    low_pass(n, pass, stop, in_rate.into())
}

/// The second filter's taps (an odd number), for an output rate below [`FIRST_RATE`].
fn second_taps(out_rate: u32) -> Vec<f64> {
    let pass = if out_rate == 88_200 { 36_000.0 } else { 20_000.0 };
    let stop = f64::from(out_rate) / 2.0;
    let n = taps_for(pass, stop, FIRST_RATE.into()) | 1;
    low_pass(n, pass, stop, FIRST_RATE.into())
}

/// The first filter as look-up tables: for each byte of its window, the sum of its eight taps
/// with the signs of each possible byte's bits.
fn byte_tables(taps: &[f64]) -> Vec<[f32; 256]> {
    let (eights, _) = taps.as_chunks::<8>();
    eights
        .iter()
        .map(|eight| {
            std::array::from_fn(|byte| {
                eight
                    .iter()
                    .enumerate()
                    .map(|(i, h)| if byte & (0x80 >> i) != 0 { *h } else { -*h })
                    .sum::<f64>() as f32
            })
        })
        .collect()
}

fn look_up(tables: &[[f32; 256]], window: &[u8]) -> f64 {
    let mut sums = [0f64; 4];
    for (t, w) in tables.as_chunks::<4>().0.iter().zip(window.as_chunks::<4>().0) {
        for lane in 0..4 {
            sums[lane] += f64::from(t[lane][usize::from(w[lane])]);
        }
    }
    sums.iter().sum()
}

fn dot(a: &[f64], b: &[f64]) -> f64 {
    let mut sums = [0f64; 8];
    let ((a8, a_rest), (b8, b_rest)) = (a.as_chunks::<8>(), b.as_chunks::<8>());
    let rest: f64 = a_rest.iter().zip(b_rest).map(|(x, y)| x * y).sum();
    for (x, y) in a8.iter().zip(b8) {
        for lane in 0..8 {
            sums[lane] += x[lane] * y[lane];
        }
    }
    sums.iter().sum::<f64>() + rest
}

/// What the filters hold of the stream so far.
struct State {
    /// Per channel: the DSD bytes the first filter still needs.
    bytes: Vec<Vec<u8>>,
    /// Per channel: the samples at [`FIRST_RATE`] the second one still needs.
    first: Vec<Vec<f64>>,
    bytes_in: u64,
    frames_out: u64,
}

/// A running conversion of one DSD stream.
pub struct DsdToPcm {
    in_rate: u32,
    out_rate: u32,
    channels: usize,
    tables: Vec<[f32; 256]>,
    /// The second filter; empty at [`FIRST_RATE`].
    second: Vec<f64>,
    state: State,
    /// Output not given out yet (interleaved): the last frames may have to fade.
    held: Vec<f64>,
    /// Frames of the fade-in done; all of them when the stream goes on from another.
    faded_in: usize,
    /// Another conversion goes on with this stream: nothing to fade, the filters are empty.
    handed_over: bool,
}

impl std::fmt::Debug for DsdToPcm {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "DsdToPcm({} -> {} Hz, {} ch)",
            self.in_rate, self.out_rate, self.channels
        )
    }
}

impl DsdToPcm {
    /// `in_rate` is a multiple of DSD64's bit rate, `out_rate` one of [`PCM_RATES`].
    pub fn new(in_rate: u32, out_rate: u32, channels: usize) -> Result<Self, String> {
        if in_rate == 0 || !in_rate.is_multiple_of(AudioFormat::DSD64_RATE) {
            return Err(format!("{in_rate} is no DSD rate"));
        }
        if !PCM_RATES.contains(&out_rate) || channels == 0 {
            return Err(format!(
                "no conversion from DSD to {out_rate} Hz, {channels} channels"
            ));
        }
        let mut s = Self {
            in_rate,
            out_rate,
            channels,
            tables: byte_tables(&first_taps(in_rate)),
            second: if out_rate == FIRST_RATE {
                Vec::new()
            } else {
                second_taps(out_rate)
            },
            state: State {
                bytes: Vec::new(),
                first: Vec::new(),
                bytes_in: 0,
                frames_out: 0,
            },
            held: Vec::new(),
            faded_in: 0,
            handed_over: false,
        };
        s.reset();
        Ok(s)
    }

    pub fn out_rate(&self) -> u32 {
        self.out_rate
    }

    /// DSD bytes (per channel) per output frame.
    pub fn bytes_per_frame(&self) -> u64 {
        u64::from(self.in_rate / self.out_rate / 8)
    }

    /// Output frames a stream of `bytes` per channel makes.
    pub fn frames_for(&self, bytes: u64) -> u64 {
        bytes.div_ceil(self.bytes_per_frame())
    }

    /// How many output frames before a place a conversion must begin to give the same samples
    /// from there on as one of the whole stream.
    pub fn run_up_frames(&self) -> u64 {
        self.frames_for(self.reach_bytes()) + self.fade_frames() as u64 + 1
    }

    /// How far to either side of an output frame the filters look, in bytes per channel.
    fn reach_bytes(&self) -> u64 {
        let step = u64::from(self.in_rate / FIRST_RATE / 8);
        self.tables.len() as u64 / 2 + (self.second.len() as u64 / 2) * step
    }

    fn fade_frames(&self) -> usize {
        (self.out_rate / FADES_PER_SECOND) as usize
    }

    /// Begin a new stream: what the last one left is dropped (a seek).
    pub fn reset(&mut self) {
        self.state = State {
            bytes: vec![vec![DSD_SILENCE; self.tables.len() / 2]; self.channels],
            first: vec![vec![0.0; self.second.len() / 2]; self.channels],
            bytes_in: 0,
            frames_out: 0,
        };
        self.held.clear();
        self.faded_in = 0;
        self.handed_over = false;
    }

    /// Go on with the stream of `before`, whose track has ended, as if this one's were the same:
    /// no gap and no fade between them. False (and nothing changed) when they differ in rate or
    /// channels, or one of them has begun or ended otherwise.
    pub fn take_over(&mut self, before: &mut DsdToPcm) -> bool {
        let same = (self.in_rate, self.out_rate, self.channels)
            == (before.in_rate, before.out_rate, before.channels);
        if !same || self.state.bytes_in > 0 || before.state.bytes_in == 0 {
            return false;
        }
        std::mem::swap(&mut self.state, &mut before.state);
        self.faded_in = before.faded_in;
        before.handed_over = true;
        true
    }

    /// Feed DSD in the `pm_model` layout (one byte per channel, oldest bit first); gives the
    /// interleaved output that is ready, often none.
    pub fn push(&mut self, interleaved: &[u8]) -> Vec<f64> {
        self.filter(interleaved);
        let fade = self.fade_frames();
        let frames = self.held.len() / self.channels;
        if frames < fade + (self.out_rate / BLOCKS_PER_SECOND) as usize {
            return Vec::new();
        }
        let rest = self.held.split_off((frames - fade) * self.channels);
        std::mem::replace(&mut self.held, rest)
    }

    /// The end of the stream: all that is left, faded out unless another one goes on with it.
    pub fn finish(&mut self) -> Vec<f64> {
        if !self.handed_over && self.state.bytes_in > 0 {
            let bytes_in = self.state.bytes_in;
            let target = self.frames_for(bytes_in);
            let silence = (self.reach_bytes() + self.bytes_per_frame()) as usize;
            self.filter(&vec![DSD_SILENCE; silence * self.channels]);
            let over = (self.state.frames_out - target) as usize * self.channels;
            self.held.truncate(self.held.len() - over);
            let frames = self.held.len() / self.channels;
            let fade = self.fade_frames();
            for (i, frame) in self.held.chunks_exact_mut(self.channels).enumerate() {
                let left = frames - i;
                if left <= fade {
                    frame.iter_mut().for_each(|s| *s *= fade_gain(left - 1, fade));
                }
            }
        }
        let out = std::mem::take(&mut self.held);
        self.reset();
        out
    }

    /// Run the filters over `interleaved` into `held`.
    fn filter(&mut self, interleaved: &[u8]) {
        let (ch, len) = (self.channels, self.tables.len());
        let step = (self.in_rate / FIRST_RATE / 8) as usize;
        self.state.bytes_in += (interleaved.len() / ch) as u64;
        let begin = self.held.len();
        for c in 0..ch {
            let bytes = &mut self.state.bytes[c];
            bytes.extend(interleaved.iter().skip(c).step_by(ch));
            let first = &mut self.state.first[c];
            let mut at = 0;
            while at + len <= bytes.len() {
                first.push(look_up(&self.tables, &bytes[at..at + len]));
                at += step;
            }
            bytes.drain(..at);

            let window = self.second.len().max(1);
            let step = (FIRST_RATE / self.out_rate) as usize;
            let (mut at, mut frame) = (0, begin + c);
            while at + window <= first.len() {
                let y = if self.second.is_empty() {
                    first[at]
                } else {
                    dot(&self.second, &first[at..at + window])
                };
                // The first channel makes room for the others
                if c == 0 {
                    self.held.resize(frame + ch, 0.0);
                }
                self.held[frame] = y;
                frame += ch;
                at += step;
            }
            first.drain(..at);
        }
        let fade = self.fade_frames();
        for frame in self.held[begin..].chunks_exact_mut(ch) {
            if self.faded_in >= fade {
                break;
            }
            frame
                .iter_mut()
                .for_each(|s| *s *= fade_gain(self.faded_in, fade));
            self.faded_in += 1;
        }
        self.state.frames_out += ((self.held.len() - begin) / ch) as u64;
    }
}

/// A raised cosine from 0 towards 1, `i` of `n` frames in.
fn fade_gain(i: usize, n: usize) -> f64 {
    0.5 - 0.5 * (PI * i as f64 / n as f64).cos()
}

/// Test signals: a sine as a DSD stream.
#[cfg(test)]
pub(crate) mod synth {
    use std::f64::consts::PI;

    /// `frames` bytes per channel of a sine of `hz`, `level` of full scale (0.5 is 0 dB DSD), by a
    /// second-order sigma-delta modulator, the same in every channel.
    pub fn sine(rate: u32, hz: f64, level: f64, frames: usize, channels: usize) -> Vec<u8> {
        let (mut a, mut b) = (0.0f64, 0.0f64);
        let mut out = Vec::with_capacity(frames * channels);
        for f in 0..frames {
            let mut byte = 0u8;
            for bit in 0..8 {
                let t = (f * 8 + bit) as f64 / f64::from(rate);
                let x = level * (2.0 * PI * hz * t).sin();
                let y = if b >= 0.0 { 1.0 } else { -1.0 };
                a += x - y;
                b += a - 2.0 * y;
                byte = byte << 1 | u8::from(y > 0.0);
            }
            out.extend(std::iter::repeat_n(byte, channels));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATES: [u32; 4] = [
        AudioFormat::DSD64_RATE,
        AudioFormat::DSD128_RATE,
        AudioFormat::DSD256_RATE,
        AudioFormat::DSD512_RATE,
    ];

    fn convert(c: &mut DsdToPcm, dsd: &[u8], chunk: usize) -> Vec<f64> {
        let mut out = Vec::new();
        for part in dsd.chunks(chunk) {
            out.extend(c.push(part));
        }
        out.extend(c.finish());
        out
    }

    /// The gain of a symmetric filter at `hz`.
    fn gain(taps: &[f64], hz: f64, rate: f64) -> f64 {
        let mid = (taps.len() - 1) as f64 / 2.0;
        taps.iter()
            .enumerate()
            .map(|(i, h)| h * (2.0 * PI * hz / rate * (i as f64 - mid)).cos())
            .sum::<f64>()
            .abs()
    }

    fn db(x: f64) -> f64 {
        20.0 * x.max(1e-30).log10()
    }

    /// The sine of `hz` in `x` (amplitude), and the RMS of what else is in there.
    fn sine_and_rest(x: &[f64], hz: f64, rate: f64) -> (f64, f64) {
        let n = x.len() as f64;
        let w = |i: usize| 2.0 * PI * hz * i as f64 / rate;
        let (mut s, mut c) = (0.0, 0.0);
        for (i, v) in x.iter().enumerate() {
            s += v * w(i).sin();
            c += v * w(i).cos();
        }
        let (s, c) = (2.0 * s / n, 2.0 * c / n);
        let rest = x
            .iter()
            .enumerate()
            .map(|(i, v)| (v - s * w(i).sin() - c * w(i).cos()).powi(2));
        ((s * s + c * c).sqrt(), (rest.sum::<f64>() / n).sqrt())
    }

    /// The RMS of `x` between `from` and `to` Hz (Hann window, one DFT line every `1/seconds`).
    fn band_rms(x: &[f64], from: f64, to: f64, rate: f64) -> f64 {
        let n = x.len();
        let mut planner = realfft::RealFftPlanner::<f64>::new();
        let fft = planner.plan_fft_forward(n);
        let mut input: Vec<f64> = x
            .iter()
            .enumerate()
            .map(|(i, v)| v * (0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos()))
            .collect();
        let mut lines = fft.make_output_vec();
        fft.process(&mut input, &mut lines).unwrap();
        let power: f64 = lines
            .iter()
            .enumerate()
            .filter(|(k, _)| (from..to).contains(&(*k as f64 * rate / n as f64)))
            .map(|(_, l)| l.norm_sqr())
            .sum();
        // (a Hann window keeps 3/8 of the power)
        (2.0 * power / 0.375).sqrt() / n as f64
    }

    /// Flat where music is, 120 dB down where the noise (and, folded back, the next band) is.
    #[test]
    fn the_filters_are_flat_in_the_audio_band_and_deep_beyond() {
        for rate in RATES {
            let taps = first_taps(rate);
            let (pass, stop) = if rate == RATES[0] {
                (20e3, 50e3)
            } else {
                (40e3, 80e3)
            };
            let r = f64::from(rate);
            let mut worst = (0.0f64, -400.0f64);
            for i in 0..=400 {
                let f = f64::from(i) / 400.0;
                worst.0 = worst.0.max(db(gain(&taps, f * pass, r)).abs());
                worst.1 = worst.1.max(db(gain(&taps, stop + f * (r / 2.0 - stop), r)));
            }
            println!(
                "{rate}: {} taps, ripple {:.6} dB, stopband {:.1} dB",
                taps.len(),
                worst.0,
                worst.1
            );
            assert!(worst.0 < 0.001, "{rate}: ripple {} dB", worst.0);
            assert!(worst.1 < -118.0, "{rate}: stopband {} dB", worst.1);
        }
        for (rate, pass) in [(88_200u32, 36e3), (44_100, 20e3)] {
            let taps = second_taps(rate);
            let (r, stop) = (f64::from(FIRST_RATE), f64::from(rate) / 2.0);
            let mut worst = (0.0f64, -400.0f64);
            for i in 0..=400 {
                let f = f64::from(i) / 400.0;
                worst.0 = worst.0.max(db(gain(&taps, f * pass, r)).abs());
                worst.1 = worst.1.max(db(gain(&taps, stop + f * (r / 2.0 - stop), r)));
            }
            println!(
                "to {rate}: {} taps, ripple {:.6} dB, stopband {:.1} dB",
                taps.len(),
                worst.0,
                worst.1
            );
            assert!(worst.0 < 0.001 && worst.1 < -118.0, "to {rate}: {worst:?}");
        }
    }

    /// The tables are the filter: the same sum as bit by bit.
    #[test]
    fn a_table_look_up_is_the_sum_of_its_bits() {
        let taps = first_taps(AudioFormat::DSD64_RATE);
        let tables = byte_tables(&taps);
        let bytes: Vec<u8> = (0..tables.len()).map(|i| (i * 37 + 11) as u8).collect();
        let slow: f64 = taps
            .iter()
            .enumerate()
            .map(|(i, h)| {
                if bytes[i / 8] & (0x80 >> (i % 8)) != 0 {
                    *h
                } else {
                    -*h
                }
            })
            .sum();
        assert!((look_up(&tables, &bytes) - slow).abs() < 1e-7);
    }

    /// A sine at 0 dB DSD comes out at its pitch and at -6.02 dBFS, in time, and as long as it
    /// went in; what the 1-bit stream adds is far below it in the audio band.
    #[test]
    fn a_sine_keeps_its_pitch_level_place_and_length() {
        for rate in RATES {
            for out_rate in PCM_RATES {
                // A quarter of a second of 1 kHz
                let frames = (rate / 32) as usize;
                let dsd = synth::sine(rate, 1000.0, 0.5, frames, 1);
                let mut c = DsdToPcm::new(rate, out_rate, 1).unwrap();
                let out = convert(&mut c, &dsd, 4096);
                assert_eq!(out.len(), (out_rate / 4) as usize, "{rate} to {out_rate}: length");
                // 200 ms in the middle: whole periods
                let (from, n) = ((out_rate / 40) as usize, (out_rate / 5) as usize);
                let mid = &out[from..from + n];
                let (level, _) = sine_and_rest(mid, 1000.0, out_rate.into());
                assert!(
                    (db(level) + 6.0206).abs() < 0.01,
                    "{rate} to {out_rate}: {} dBFS",
                    db(level)
                );
                // In time: as the sine itself, to a hundredth of its period
                let want: Vec<f64> = (from..from + n)
                    .map(|i| 0.5 * (2.0 * PI * 1000.0 * i as f64 / f64::from(out_rate)).sin())
                    .collect();
                let off = mid
                    .iter()
                    .zip(&want)
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0, f64::max);
                assert!(off < 0.03, "{rate} to {out_rate}: {off} from the sine");
                let noise = (band_rms(mid, 20.0, 900.0, out_rate.into()).powi(2)
                    + band_rms(mid, 1100.0, 20_000.0, out_rate.into()).powi(2))
                .sqrt();
                println!(
                    "{rate} to {out_rate}: {:.3} dBFS, noise to 20 kHz {:.1} dBFS",
                    db(level),
                    db(noise)
                );
                assert!(
                    db(noise) < -72.0,
                    "{rate} to {out_rate}: noise {} dBFS",
                    db(noise)
                );
            }
        }
    }

    /// The noise DSD carries above the audio band is taken out: what is left from 50 kHz (80 kHz
    /// for DSD128) is under -110 dBFS, while the bits themselves are full-scale noise.
    #[test]
    fn the_noise_above_the_band_is_gone() {
        for (rate, from) in [(RATES[0], 52e3), (RATES[1], 82e3)] {
            let dsd = synth::sine(rate, 1000.0, 0.5, (rate / 32) as usize, 1);
            let mut c = DsdToPcm::new(rate, 176_400, 1).unwrap();
            let out = convert(&mut c, &dsd, 4096);
            let mid = &out[4410..4410 + 35_280];
            let left = band_rms(mid, from, 88_200.0, 176_400.0);
            println!("{rate}: {:.1} dBFS from {from} Hz", db(left));
            assert!(db(left) < -110.0, "{rate}: {} dBFS above {from} Hz", db(left));
        }
    }

    #[test]
    fn silence_is_silence_from_the_first_sample_to_the_last() {
        for rate in RATES {
            for out_rate in PCM_RATES {
                let mut c = DsdToPcm::new(rate, out_rate, 2).unwrap();
                let out = convert(&mut c, &vec![DSD_SILENCE; rate as usize / 40], 4096 * 2);
                let peak = out.iter().fold(0.0f64, |p, s| p.max(s.abs()));
                println!("{rate} to {out_rate}: silence peaks at {:.1} dBFS", db(peak));
                // (one step of 24 bits is -138.5 dBFS)
                assert!(db(peak) < -138.0, "{rate} to {out_rate}: {} dBFS", db(peak));
            }
        }
    }

    /// Bits that say nothing but "up" (a broken file) reach full scale and go no further than the
    /// filter's overshoot, which the last stage clamps.
    #[test]
    fn level_has_full_scale_as_its_limit() {
        let mut c = DsdToPcm::new(RATES[0], 176_400, 1).unwrap();
        let out = convert(&mut c, &vec![0xFF; 40_000], 4096);
        assert!((out[10_000] - 1.0).abs() < 1e-6);
    }

    /// How a stream is cut into blocks changes nothing.
    #[test]
    fn blocks_of_any_size_give_the_same_samples() {
        let dsd = synth::sine(RATES[1], 997.0, 0.4, 60_000, 2);
        for out_rate in PCM_RATES {
            let mut c = DsdToPcm::new(RATES[1], out_rate, 2).unwrap();
            let whole = convert(&mut c, &dsd, dsd.len());
            assert_eq!(convert(&mut c, &dsd, 2 * 4096), whole);
            assert_eq!(convert(&mut c, &dsd, 2 * 77), whole);
        }
    }

    /// The largest step between two samples of `x`, the click a join would be.
    fn step(x: &[f64]) -> f64 {
        x.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0, f64::max)
    }

    /// Two tracks cut out of one recording anywhere come out as the recording does, sample by
    /// sample: nothing is heard of the cut, and no frame is added or lost.
    #[test]
    fn a_track_goes_on_from_the_one_before_without_a_seam() {
        for out_rate in PCM_RATES {
            let dsd = synth::sine(RATES[1], 440.0, 0.5, 120_000, 2);
            let whole = convert(&mut DsdToPcm::new(RATES[1], out_rate, 2).unwrap(), &dsd, 8192);
            // (not at a whole output frame either)
            let (a, b) = dsd.split_at(2 * 50_003);
            let mut one = DsdToPcm::new(RATES[1], out_rate, 2).unwrap();
            let mut two = DsdToPcm::new(RATES[1], out_rate, 2).unwrap();
            let mut out = Vec::new();
            a.chunks(8192).for_each(|p| out.extend(one.push(p)));
            assert!(two.take_over(&mut one));
            out.extend(one.finish());
            let first = out.len() / 2;
            b.chunks(8192).for_each(|p| out.extend(two.push(p)));
            out.extend(two.finish());
            assert_eq!(out, whole, "to {out_rate}");
            // The first track ends within a few milliseconds of where its bits end
            let ends = one.frames_for(50_003) as i64;
            assert!(
                (first as i64 - ends).abs() < i64::from(out_rate) / 200,
                "{first} of {ends}"
            );
        }
        // Another rate is another stream
        let mut one = DsdToPcm::new(RATES[0], 88_200, 2).unwrap();
        one.push(&[DSD_SILENCE; 800]);
        assert!(!DsdToPcm::new(RATES[1], 88_200, 2).unwrap().take_over(&mut one));
    }

    /// A stream that begins (a start, a seek) or ends in the middle of a loud tone makes no step:
    /// none larger than the tone's own.
    #[test]
    fn no_click_where_a_stream_begins_ends_or_is_sought() {
        let (rate, out_rate) = (RATES[1], 176_400);
        let tone = synth::sine(rate, 100.0, 0.5, 200_000, 1);
        // (a quarter of a period in: the tone is at its peak)
        let cut = &tone[1764..1764 + 7056 * 9];
        let own = 0.5 * 2.0 * PI * 100.0 / f64::from(out_rate);
        // A fade of 2 ms from 0 to the peak is steepest in its middle
        let fade = 0.5 * PI / 2.0 / (f64::from(out_rate) / 500.0);
        let mut c = DsdToPcm::new(rate, out_rate, 1).unwrap();
        let out = convert(&mut c, cut, 4096);
        assert!(out[0].abs() < 1e-6 && out[out.len() - 1].abs() < 1e-6);
        assert!(step(&out) < own + fade * 1.1, "{} of {}", step(&out), own + fade);
        // Sought: what was held is not heard after it
        c.push(&tone);
        c.reset();
        assert_eq!(convert(&mut c, cut, 4096), out);
    }

    /// Real time a minute of stereo takes, for the record: `cargo test --release -p pm-audio
    /// conversion_time -- --ignored --nocapture`.
    #[test]
    #[ignore = "a measurement"]
    fn conversion_time() {
        for (rate, name) in RATES.into_iter().zip(["DSD64", "DSD128", "DSD256", "DSD512"]) {
            let block = synth::sine(rate, 1000.0, 0.5, 4096, 2);
            for out_rate in PCM_RATES {
                let mut c = DsdToPcm::new(rate, out_rate, 2).unwrap();
                let blocks = rate as usize / 8 * 60 / 4096;
                let t = std::time::Instant::now();
                let mut n = 0;
                for _ in 0..blocks {
                    n += c.push(std::hint::black_box(&block)).len();
                }
                std::hint::black_box(n);
                let s = t.elapsed().as_secs_f64();
                println!(
                    "{name} to {out_rate}: {s:.3} s for a minute of stereo, {:.2} % of one core",
                    s / 0.6
                );
            }
        }
    }
}
