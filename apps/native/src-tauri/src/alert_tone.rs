//! The alert tones of Klaxon 1, built as waveforms: each is a short run of plain sine beeps.

use crate::alert_plan::{Level, Sound};

const RATE: u32 = 44_100;
/// Each beep fades in and out over this long, so it starts and stops without a click.
const FADE_SAMPLES: u32 = RATE * 6 / 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tone {
    Chime,
    Klaxon,
    Siren,
}

impl Tone {
    /// The tone for an alert: the owner's choice, or by priority as Klaxon 1 has it. `None` is silence.
    pub(crate) fn pick(sound: Sound, level: Level) -> Option<Self> {
        match (sound, level) {
            (Sound::Mute, _) => None,
            (Sound::Chime, _) | (Sound::Default, Level::Quiet) => Some(Self::Chime),
            (Sound::Klaxon, _) | (Sound::Default, Level::Normal) => Some(Self::Klaxon),
            (Sound::Siren, _) | (Sound::Default, Level::Urgent) => Some(Self::Siren),
        }
    }

    /// Frequency in hertz, length in milliseconds and loudness of each beep.
    fn beeps(self) -> Vec<(f32, u32, f32)> {
        match self {
            // A soft falling pair.
            Self::Chime => vec![(880.0, 180, 0.22), (660.0, 220, 0.18)],
            // The two-tone alarm, twice.
            Self::Klaxon => [(540.0, 220, 0.32), (880.0, 220, 0.32)].repeat(2),
            // A tight high alternation, four times.
            Self::Siren => [(880.0, 120, 0.42), (1100.0, 120, 0.42)].repeat(4),
        }
    }

    /// The tone as a 16-bit mono WAV file.
    pub(crate) fn wav(self) -> Vec<u8> {
        let mut samples: Vec<i16> = Vec::new();
        for (frequency, milliseconds, loudness) in self.beeps() {
            let count = RATE * milliseconds / 1000;
            for index in 0..count {
                let edge = index.min(count - 1 - index).min(FADE_SAMPLES) as f32 / FADE_SAMPLES as f32;
                let angle = std::f32::consts::TAU * frequency * index as f32 / RATE as f32;
                samples.push((angle.sin() * loudness * edge * f32::from(i16::MAX)) as i16);
            }
        }
        let data = (samples.len() * 2) as u32;
        let mut wav = Vec::with_capacity(44 + data as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        // PCM, one channel.
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&RATE.to_le_bytes());
        wav.extend_from_slice(&(RATE * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data.to_le_bytes());
        for sample in samples {
            wav.extend_from_slice(&sample.to_le_bytes());
        }
        wav
    }
}

/// How many times an alert's tone plays and how long between starts, as in Klaxon 1: once for a quiet alert, 5 times
/// 8 seconds apart for a normal one, 30 times 4 seconds apart for an urgent one.
pub(crate) fn repeats(level: Level) -> (u32, u64) {
    match level {
        Level::Quiet => (1, 0),
        Level::Normal => (5, 8_000),
        Level::Urgent => (30, 4_000),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_tone_is_a_well_formed_wav_that_starts_and_ends_silent() {
        for (tone, milliseconds, loudest) in [(Tone::Chime, 400, 0.22), (Tone::Klaxon, 880, 0.32), (Tone::Siren, 960, 0.42)] {
            let wav = tone.wav();
            let samples = RATE * milliseconds / 1000;
            assert_eq!(wav.len() as u32, 44 + samples * 2, "{tone:?}");
            assert_eq!(&wav[..4], b"RIFF");
            assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()), wav.len() as u32 - 8);
            assert_eq!(&wav[8..16], b"WAVEfmt ");
            assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), RATE);
            assert_eq!(&wav[36..40], b"data");
            assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()), samples * 2);
            let pcm: Vec<i16> = wav[44..].chunks_exact(2).map(|pair| i16::from_le_bytes([pair[0], pair[1]])).collect();
            assert_eq!((pcm[0], *pcm.last().unwrap()), (0, 0));
            let peak = pcm.iter().map(|sample| sample.unsigned_abs()).max().unwrap();
            let limit = (loudest * f32::from(i16::MAX)) as u16;
            assert!(peak <= limit && peak > limit * 9 / 10, "{tone:?} peaks at {peak}");
        }
    }

    #[test]
    fn the_tone_follows_the_priority_unless_the_owner_chose_one() {
        assert_eq!(Tone::pick(Sound::Default, Level::Quiet), Some(Tone::Chime));
        assert_eq!(Tone::pick(Sound::Default, Level::Normal), Some(Tone::Klaxon));
        assert_eq!(Tone::pick(Sound::Default, Level::Urgent), Some(Tone::Siren));
        assert_eq!(Tone::pick(Sound::Chime, Level::Urgent), Some(Tone::Chime));
        assert_eq!(Tone::pick(Sound::Siren, Level::Quiet), Some(Tone::Siren));
        assert_eq!(Tone::pick(Sound::Klaxon, Level::Quiet), Some(Tone::Klaxon));
        assert_eq!(Tone::pick(Sound::Mute, Level::Urgent), None);
        assert_eq!((repeats(Level::Quiet), repeats(Level::Normal), repeats(Level::Urgent)), ((1, 0), (5, 8_000), (30, 4_000)));
    }
}
