//! Play the same generated PCM as Windows through PipeWire's PulseAudio server or PulseAudio.
//! The player receives no reminder text. Dropping the handle cancels playback and future repeats.
use crate::{
    alert_plan::{Level, Sound},
    alert_tone::{repeats, Tone},
};
use std::{
    io::Write,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

pub(super) fn play(sound: Sound, level: Level) -> Option<mpsc::Sender<()>> {
    let tone = Tone::pick(sound, level)?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let (count, interval) = repeats(level);
        let wave = tone.wav();
        for _ in 0..count {
            let start = Instant::now();
            let Ok(mut child) = Command::new("/usr/bin/paplay")
                .args([
                    "--raw",
                    "--format=s16le",
                    "--rate=44100",
                    "--channels=1",
                    "--client-name=Klaxon Planner",
                ])
                .env_remove("LD_LIBRARY_PATH")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            else {
                return;
            };
            let mut pipe = child.stdin.take().unwrap();
            let pcm = wave[44..].to_vec();
            thread::spawn(move || {
                let _ = pipe.write_all(&pcm);
            });
            while matches!(child.try_wait(), Ok(None)) {
                if start.elapsed() > Duration::from_secs(3)
                    || !matches!(
                        rx.recv_timeout(Duration::from_millis(50)),
                        Err(mpsc::RecvTimeoutError::Timeout)
                    )
                {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
            }
            let remaining = Duration::from_millis(interval).saturating_sub(start.elapsed());
            if !matches!(rx.recv_timeout(remaining), Err(mpsc::RecvTimeoutError::Timeout)) {
                return;
            }
        }
    });
    Some(tx)
}
