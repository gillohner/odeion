//! What a renderer accepts, and how to offer the stream so DLNA TVs take it.
//!
//! - `ConnectionManager.GetProtocolInfo` lists the renderer's sink formats. WAV (`audio/wav`,
//!   `audio/x-wav`) carries any rate and 16/24 bits as-is.
//! - Many TVs (LG and Samsung models among them) only take DLNA's own LPCM: `audio/L16`,
//!   big-endian 16-bit. The node serves that too (`stream.l16`), and the zone's signal path shows
//!   the requantization to 16 bits.
//! - A renderer that lists neither gets no zone: it would only ever fail.
//! - The fourth protocolInfo field tells a DLNA device this is a live stream. That field is also
//!   sent as `contentFeatures.dlna.org` on the HTTP answer, with `transferMode.dlna.org: Streaming`,
//!   because some TVs refuse a stream without them.

use crate::{soap, Renderer, UpnpError};
use pm_model::AudioFormat;
use pm_zones::outputs::DsdContainer;

pub const CONNECTION_MANAGER: &str = "urn:schemas-upnp-org:service:ConnectionManager:1";

/// A live stream: no seeking by range or time, streaming transfer, DLNA 1.5.
pub const LIVE_FLAGS: &str = "DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000";

/// How the stream is offered to a renderer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamKind {
    /// RIFF WAV under the MIME type the renderer listed.
    Wav { mime: String },
    /// DLNA LPCM: raw big-endian 16-bit PCM, `audio/L16;rate=…;channels=…`.
    L16,
    /// DSD as it is, as a DSF or DFF file of the track's length.
    Dsd { container: DsdContainer, mime: String },
}

/// How a renderer takes DSD files ([`choose_dsd`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DsdOffer {
    pub kind: StreamKind,
    /// The highest bit rate it is offered.
    pub max_rate: u32,
}

impl StreamKind {
    /// The path segment the node serves this kind under.
    pub fn file(&self) -> &'static str {
        match self {
            StreamKind::Wav { .. } => "stream.wav",
            StreamKind::L16 => "stream.l16",
            StreamKind::Dsd { container, mime } => {
                let x = mime.to_ascii_lowercase().starts_with("audio/x-");
                match container {
                    DsdContainer::Dsf if x => "stream.dsf",
                    DsdContainer::Dsf => "song.dsf",
                    DsdContainer::Dff if x => "stream.dff",
                    DsdContainer::Dff => "song.dff",
                }
            }
        }
    }

    pub fn mime(&self, rate_hz: u32, channels: u8) -> String {
        match self {
            StreamKind::Wav { mime } | StreamKind::Dsd { mime, .. } => mime.clone(),
            StreamKind::L16 => format!("audio/L16;rate={rate_hz};channels={channels}"),
        }
    }

    /// The DLNA fourth field: the LPCM profile for L16, flags for both.
    pub fn content_features(&self) -> String {
        match self {
            StreamKind::Wav { .. } | StreamKind::Dsd { .. } => LIVE_FLAGS.to_string(),
            StreamKind::L16 => format!("DLNA.ORG_PN=LPCM;{LIVE_FLAGS}"),
        }
    }

    pub fn protocol_info(&self, rate_hz: u32, channels: u8) -> String {
        format!(
            "http-get:*:{}:{}",
            self.mime(rate_hz, channels),
            self.content_features()
        )
    }
}

/// The renderer's sink protocolInfo entries; empty when it has no ConnectionManager.
pub fn sink_protocols(r: &Renderer) -> Result<Vec<String>, UpnpError> {
    let Some(cm) = &r.connection_manager else {
        return Ok(Vec::new());
    };
    let xml = soap::call(cm, CONNECTION_MANAGER, "GetProtocolInfo", &[])?;
    Ok(soap::element_text(&xml, "Sink")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect())
}

/// Pick how to stream to a renderer from its sink list. `None`: it takes no PCM over HTTP.
/// An empty list (no ConnectionManager, or it did not answer) gets WAV and a chance.
pub fn choose(sinks: &[String]) -> Option<StreamKind> {
    if sinks.is_empty() {
        return Some(StreamKind::Wav {
            mime: "audio/wav".into(),
        });
    }
    let mut l16 = false;
    let mut wav: Option<String> = None;
    for p in sinks {
        let mut parts = p.splitn(4, ':');
        let (proto, _, mime) = (parts.next(), parts.next(), parts.next());
        if !matches!(proto, Some("http-get") | Some("*")) {
            continue;
        }
        let Some(mime) = mime else { continue };
        let base = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        match base.as_str() {
            "audio/wav" | "audio/x-wav" | "audio/wave" | "audio/vnd.wave" if wav.is_none() => {
                wav = Some(mime.split(';').next().unwrap_or(mime).trim().to_string())
            }
            "audio/l16" => l16 = true,
            "*" | "audio/*" if wav.is_none() => wav = Some("audio/wav".into()),
            _ => {}
        }
    }
    match (wav, l16) {
        (Some(mime), _) => Some(StreamKind::Wav { mime }),
        (None, true) => Some(StreamKind::L16),
        (None, false) => None,
    }
}

/// How to give a renderer DSD as it is, when its sink list names DSF or DFF files (`*` names no
/// DSD). DSF first: it is the one most players know.
///
/// The highest rate: what the entry states; else DSD128 for Linn, which states that for its
/// Katalyst players from Davaar 60 on (docs.linn.co.uk, DSD_Support), and DSD64 for others.
pub fn choose_dsd(sinks: &[String], linn: bool) -> Option<DsdOffer> {
    let listed = |names: [&str; 2], container| {
        sinks.iter().find_map(|p| {
            let mut parts = p.splitn(4, ':');
            let (proto, _, mime) = (parts.next()?, parts.next()?, parts.next()?);
            let mut words = mime.split(';').map(str::trim);
            let name = words
                .next()
                .filter(|m| names.contains(&m.to_ascii_lowercase().as_str()))?;
            if !matches!(proto, "http-get" | "*") {
                return None;
            }
            let stated = words
                .filter_map(|w| w.split_once('='))
                .filter(|(k, _)| matches!(k.to_ascii_lowercase().as_str(), "rate" | "samplerate"))
                .find_map(|(_, v)| v.parse::<u32>().ok())
                .filter(|r| (AudioFormat::DSD64_RATE..=AudioFormat::DSD512_RATE).contains(r));
            let usual = if linn {
                AudioFormat::DSD128_RATE
            } else {
                AudioFormat::DSD64_RATE
            };
            Some(DsdOffer {
                kind: StreamKind::Dsd {
                    container,
                    mime: name.to_string(),
                },
                max_rate: stated.unwrap_or(usual),
            })
        })
    };
    listed(["audio/dsf", "audio/x-dsf"], DsdContainer::Dsf)
        .or_else(|| listed(["audio/dff", "audio/x-dff"], DsdContainer::Dff))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A renderer gets DSD as it is only when it names the files, and never at a rate nobody
    /// stated for it.
    #[test]
    fn dsd_goes_only_to_a_renderer_that_lists_it() {
        let offer = |sinks: &[&str], linn| {
            choose_dsd(&v(sinks), linn).map(|o| (o.kind.file(), o.kind.mime(0, 0), o.max_rate / 44_100))
        };
        // The types a Klimax DS3 lists
        let linn = [
            "http-get:*:audio/wav:*",
            "http-get:*:audio/dff:*",
            "http-get:*:audio/x-dff:*",
            "http-get:*:audio/dsf:*",
            "http-get:*:audio/x-dsf:*",
        ];
        assert_eq!(offer(&linn, true), Some(("song.dsf", "audio/dsf".into(), 128)));
        assert_eq!(offer(&linn, false), Some(("song.dsf", "audio/dsf".into(), 64)));
        assert_eq!(
            offer(&["http-get:*:audio/X-DFF:*"], false),
            Some(("stream.dff", "audio/X-DFF".into(), 64))
        );
        let stated = ["http-get:*:audio/x-dsf;rate=11289600;channels=2:*"];
        assert_eq!(
            offer(&stated, false),
            Some(("stream.dsf", "audio/x-dsf".into(), 256))
        );
        for none in [
            "http-get:*:audio/wav:*",
            "http-get:*:*:*",
            "rtsp-rtp-udp:*:audio/dsf:*",
        ] {
            assert_eq!(offer(&[none], true), None, "{none}");
        }
        assert_eq!(offer(&[], true), None);
    }

    fn v(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn wav_wins_l16_next_and_no_pcm_means_no_zone() {
        assert_eq!(
            choose(&v(&[
                "http-get:*:audio/mpeg:*",
                "http-get:*:audio/x-wav:*",
                "http-get:*:audio/L16;rate=44100;channels=2:DLNA.ORG_PN=LPCM"
            ])),
            Some(StreamKind::Wav {
                mime: "audio/x-wav".into()
            })
        );
        // An LG-style list: LPCM only.
        assert_eq!(
            choose(&v(&[
                "http-get:*:audio/mpeg:DLNA.ORG_PN=MP3",
                "http-get:*:audio/L16;rate=48000;channels=2:DLNA.ORG_PN=LPCM"
            ])),
            Some(StreamKind::L16)
        );
        assert_eq!(
            choose(&v(&["http-get:*:audio/mpeg:*", "http-get:*:audio/flac:*"])),
            None
        );
        assert_eq!(
            choose(&[]),
            Some(StreamKind::Wav {
                mime: "audio/wav".into()
            })
        );
        assert_eq!(
            choose(&v(&["http-get:*:*:*"])),
            Some(StreamKind::Wav {
                mime: "audio/wav".into()
            })
        );
        assert_eq!(choose(&v(&["rtsp-rtp-udp:*:audio/L16:*"])), None);
    }

    #[test]
    fn protocol_info_carries_the_dlna_fields() {
        assert_eq!(
            StreamKind::L16.protocol_info(44_100, 2),
            "http-get:*:audio/L16;rate=44100;channels=2:DLNA.ORG_PN=LPCM;DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"
        );
        let w = StreamKind::Wav {
            mime: "audio/wav".into(),
        };
        assert!(w
            .protocol_info(96_000, 2)
            .starts_with("http-get:*:audio/wav:DLNA.ORG_OP=00"));
        assert_eq!(w.file(), "stream.wav");
        assert_eq!(StreamKind::L16.file(), "stream.l16");
    }
}
