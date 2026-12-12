//! Sound from the remote computer (E4): the RDP audio output channel (RDPSND, [MS-RDPEA]) through
//! IronRDP's `ironrdp-rdpsnd` crate. PitikaEngine offers only uncompressed PCM (16-bit, stereo,
//! 44.1 or 22.05 kHz), so no audio codec is needed here or in the browser; every wave block goes
//! straight out as an `AUDIO` message. The browser plays it with Web Audio.

use crate::output::Output;
use ironrdp_rdpsnd::client::RdpsndClientHandler;
use ironrdp_rdpsnd::pdu::{AudioFormat, PitchPdu, VolumePdu, WaveFormat};
use pitika_protocol::Message;
use std::borrow::Cow;
use std::fmt;

/// Largest single wave block passed on (a server sends ~10-100 ms per block).
const MAX_BLOCK: usize = 1024 * 1024;

fn pcm(rate: u32, channels: u16) -> AudioFormat {
    let block_align = channels * 2;
    AudioFormat {
        format: WaveFormat::PCM,
        n_channels: channels,
        n_samples_per_sec: rate,
        n_avg_bytes_per_sec: rate * u32::from(block_align),
        n_block_align: block_align,
        bits_per_sample: 16,
        data: None,
    }
}

/// Forwards PCM wave blocks to the browser.
pub struct AudioOut {
    out: Output,
    formats: Vec<AudioFormat>,
}

impl AudioOut {
    pub fn new(out: Output) -> Self {
        AudioOut {
            out,
            formats: vec![pcm(44_100, 2), pcm(22_050, 2)],
        }
    }
}

impl fmt::Debug for AudioOut {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AudioOut").finish_non_exhaustive()
    }
}

/// The AUDIO message for one wave block, or None for a format PitikaEngine did not offer.
pub fn audio_message(format: &AudioFormat, data: &[u8]) -> Option<Message> {
    if format.format != WaveFormat::PCM
        || format.bits_per_sample != 16
        || !(1..=2).contains(&format.n_channels)
        || data.is_empty()
        || data.len() > MAX_BLOCK
    {
        return None;
    }
    Some(Message::Audio {
        rate: format.n_samples_per_sec,
        channels: format.n_channels as u8,
        pcm: data.to_vec(),
    })
}

impl RdpsndClientHandler for AudioOut {
    fn get_formats(&self) -> &[AudioFormat] {
        &self.formats
    }

    fn wave(&mut self, format: &AudioFormat, _ts: u32, data: Cow<'_, [u8]>) {
        if let Some(message) = audio_message(format, &data) {
            // A closed output ends the session elsewhere; nothing to do here.
            let _ = self.out.send(&message);
        }
    }

    fn set_volume(&mut self, _volume: VolumePdu) {}

    fn set_pitch(&mut self, _pitch: PitchPdu) {}

    fn close(&mut self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_pcm_and_drops_other_formats() {
        let f = pcm(44_100, 2);
        assert_eq!(f.n_avg_bytes_per_sec, 176_400);
        assert_eq!(
            audio_message(&f, &[1, 2, 3, 4]),
            Some(Message::Audio {
                rate: 44_100,
                channels: 2,
                pcm: vec![1, 2, 3, 4]
            })
        );
        let mut adpcm = f.clone();
        adpcm.format = WaveFormat::ADPCM;
        assert_eq!(audio_message(&adpcm, &[1, 2]), None);
        assert_eq!(audio_message(&f, &[]), None);
    }

    #[test]
    fn wave_blocks_reach_the_output() {
        let capture = crate::output::testing::Capture::default();
        let mut audio = AudioOut::new(capture.output());
        let format = audio.get_formats()[1].clone();
        audio.wave(&format, 0, Cow::Borrowed(&[9, 9]));
        assert!(matches!(
            capture.messages().as_slice(),
            [Message::Audio { rate: 22_050, .. }]
        ));
    }
}
