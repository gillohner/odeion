# ADR 0003: Symphonia for PCM containers, own readers for DSF/DFF

Status: accepted (2026-10-19).

## Context

Handoff §4 names Symphonia with an ffmpeg fallback for edge formats. Symphonia 0.6 decodes FLAC,
ALAC (in MP4), WAV and AIFF in pure Rust and verifies FLAC's STREAMINFO MD5, which gives a
bit-exactness proof for free. It has no DSD support.

## Decision

- PCM: Symphonia 0.6, with verification on. Samples are re-justified into `pm_model` layout.
- DSD: `pm-audio` has its own DSF and DFF readers. Both formats are a handful of chunks; writing
  them avoids an ffmpeg dependency on the audio path and keeps the bitstream untouched.
- ffmpeg remains the fallback for formats outside M1's list, behind a feature, in a later milestone.

## Consequences

- No native code on the decode path; the node cross-compiles to a Pi with `cargo` alone.
- DSD→PCM conversion is not provided by the readers; it is a pipeline stage (M8).

## Update 2027-01-01: the DSD to PCM stage

`pm_audio::dsd_pcm`, the first stage of the chain when an output takes no DSD.

- **Own code, no dependency.** Two linear-phase FIR filters in 64-bit float, 120 dB stopband: from the
  bit rate to 176.4 kHz with a look-up table per byte, then to 88.2 or 44.1 kHz when that is the best
  rate of the family the output takes. An output that only takes the 48 kHz family gets 176.4 kHz
  through the existing resampler.
- **Level: 0 dB DSD is -6 dBFS, no make-up gain.** DSD peaks may go 3 dB above that reference, so the
  +6 dB other players offer can clip. This is quieter than most PCM albums; ReplayGain evens it out.
- **Choice.** Automatic: native when the output takes it, else DoP, else PCM. PCM too when the zone
  changes the sound (equalizer, room correction, crossfeed, loudness, software volume, headroom),
  since a 1-bit stream can't be changed. Native and DoP chosen by hand are kept to, with an error
  that says so where they can't be. Only `OutputCaps::dsd` says what an output takes.
- **Signal path.** `dsd_to_pcm`, `Lossy`, with the formats and the reason in its note.
- **Albums without gaps.** A DSD stream cut between two tracks is not at rest at the cut. The next
  track's filter takes over the state of the last one's (`Processor::take_over`), so both play as the
  one recording they are. A stream that starts or ends on its own fades over 2 ms.
- **Players the node does not drive** (a browser, the app's own player, Subsonic apps) get the file as
  24/88.2 WAV from `/v1/library/tracks/{id}/file` and Subsonic's `stream` (`pm_audio::dsd_wav`),
  converted while it is sent, with byte ranges. Downloads stay the original file.

## Update 2027-01-01: DSD files to UPnP renderers

A renderer that names `audio/dsf` or `audio/dff` (or their `x-` forms) in its sink list gets stereo DSD
as it is. Driven over UPnP AV, which Linn's OpenHome players answer too.

- **A file, not a stream.** Linn's reader (OpenHome, `CodecDsdDsf`, `CodecDsdDff`) takes the sizes in the
  header literally and asserts that they agree, so the file has the song's exact length
  (`FrameSource::total_frames`, `pm_zones::outputs::DsdFile`). A seek starts a new file from there.
- **Not without gaps.** Each song is a file of its own, played out before the next. *Convert to PCM*
  keeps an album in one stream.
- **How high.** The rate the entry states; else DSD128 for Linn (docs.linn.co.uk, DSD_Support) and
  DSD64 for others.
- **A refusal** is an error to SetAVTransportURI or Play, an error state, or staying stopped for 3 s
  after Play without ever playing. The track is planned again as PCM from where it was, and DSD of that
  rate and above goes to PCM for 12 hours. A renderer seen playing has taken the file: who stops it then
  is somebody at the speaker, and the node does not start it again. A lost connection is no refusal.
- **Groups** play PCM: they are kept in time frame by frame, which a 1-bit stream can't be.
