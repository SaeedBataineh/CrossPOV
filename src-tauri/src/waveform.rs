//! The clip's sound as a row of peaks, for the waveform under the player's
//! filmstrip. FFmpeg decodes the first audio track to 8 kHz mono, and each bin
//! keeps the loudest sample in its slice of the clip.

use std::{path::Path, process::Command};

use crate::ffmpeg::NoWindow as _;

/// Bins across the whole clip (the player stretches them to its width).
pub const BINS: usize = 1200;
const RATE: u32 = 8000;

pub fn args(clip: &Path) -> Vec<String> {
    vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-i".into(),
        clip.to_string_lossy().into_owned(),
        "-map".into(),
        "0:a:0".into(),
        "-vn".into(),
        "-ac".into(),
        "1".into(),
        "-ar".into(),
        RATE.to_string(),
        "-f".into(),
        "s16le".into(),
        "-".into(),
    ]
}

/// The loudest sample (0..1) in each of `bins` equal slices.
pub fn peaks(samples: &[i16], bins: usize) -> Vec<f32> {
    if samples.is_empty() || bins == 0 {
        return Vec::new();
    }
    (0..bins)
        .map(|i| {
            let from = i * samples.len() / bins;
            let to = ((i + 1) * samples.len() / bins).max(from + 1).min(samples.len());
            let max = samples[from..to].iter().map(|s| s.unsigned_abs()).max().unwrap_or(0);
            max as f32 / 32768.0
        })
        .collect()
}

/// The clip's peaks; empty when it has no sound.
pub fn read(ffmpeg: &Path, clip: &Path) -> Result<Vec<f32>, String> {
    let out = Command::new(ffmpeg)
        .args(args(clip))
        .stdin(std::process::Stdio::null())
        .background()
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        // No audio stream: no waveform, not an error.
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("matches no streams") {
            return Ok(Vec::new());
        }
        return Err(err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("FFmpeg failed").to_string());
    }
    let samples: Vec<i16> = out.stdout.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
    Ok(peaks(&samples, BINS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peaks_keep_the_loudest_sample_per_bin() {
        let s = [0, 100, -16384, 5, 32767, 0, i16::MIN, 1];
        let p = peaks(&s, 4);
        assert_eq!(p.len(), 4);
        assert!((p[0] - 100.0 / 32768.0).abs() < 1e-6);
        assert!((p[1] - 0.5).abs() < 1e-6);
        assert!((p[2] - 32767.0 / 32768.0).abs() < 1e-6);
        assert!((p[3] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn more_bins_than_samples_still_fills_every_bin() {
        let p = peaks(&[1000, -2000], 5);
        assert_eq!(p.len(), 5);
        assert!(p.iter().all(|v| *v > 0.0));
        assert!(peaks(&[], 5).is_empty());
    }
}
