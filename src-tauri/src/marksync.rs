//! Puts the kill marks of your VALORANT clips exactly on the kills.
//!
//! Marks come from the match data's kill times and where the clip sits on
//! this PC's clock. That can be off by up to a second or two for one clip
//! (seen: 0.67 s on every mark of a clip, 0.03 s on another), always by the
//! same amount within a clip. Your own kills show in the kill feed (top
//! right) as a row with a yellow edge, so this finds when such a row
//! appears near each mark and moves all of the clip's marks by the amount
//! they agree on. Each clip is looked at once (`ClipMeta::marks_synced`),
//! only while no game is open.

use std::{path::Path, process::Command};

use crate::{
    clips::{self, ClipKind},
    ffmpeg::NoWindow,
};

pub(crate) const FPS: f64 = 30.0;
const W: usize = 320;
const H: usize = 150;
/// Seconds looked at before and after each mark.
const BEFORE: f64 = 2.0;
const AFTER: f64 = 1.0;
/// A new yellow-edged row: this many more yellow pixels (at 320x150).
pub(crate) const MIN_RISE: f64 = 35.0;
/// Marks whose kill-feed time agrees within this count together.
const AGREE: f64 = 0.15;
/// Moves smaller than this are left alone, and larger than this are distrusted.
const MIN_MOVE: f64 = 0.05;
const MAX_MOVE: f64 = 2.0;

/// The kill-feed area (top right of the screen), scaled to `W`x`H`, as RGB frames at `FPS`.
pub(crate) fn feed_args(clip: &Path, from: f64, secs: f64) -> Vec<String> {
    [
        "-hide_banner", "-loglevel", "error", "-ss", &format!("{from:.3}"), "-i", &clip.to_string_lossy(), "-t", &format!("{secs:.3}"), "-an",
        "-vf", &format!("fps={FPS},crop=iw/3:ih*0.28:iw*2/3:ih*0.055,scale={W}:{H}"), "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// Yellow pixels in each RGB frame (the edge of your own kill-feed rows).
pub fn yellow_counts(raw: &[u8]) -> Vec<f64> {
    raw.chunks_exact(W * H * 3)
        .map(|f| f.chunks_exact(3).filter(|p| p[0] > 200 && p[1] > 200 && p[2] < 140).count() as f64)
        .collect()
}

/// Seconds into `counts` where a new yellow row comes in (the biggest rise
/// held for a fifth of a second), if there is one.
pub fn rise(counts: &[f64]) -> Option<f64> {
    let n = 6;
    let mean = |s: &[f64]| if s.is_empty() { 0.0 } else { s.iter().sum::<f64>() / s.len() as f64 };
    (4..counts.len().saturating_sub(n))
        .map(|i| (i, mean(&counts[i..i + n]) - mean(&counts[i.saturating_sub(n)..i])))
        .filter(|&(_, score)| score > MIN_RISE)
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(i, _)| i as f64 / FPS)
}

/// How far to move all the marks: what most marks' kill-feed times agree on
/// (at least two, or the only mark), if it's worth moving.
pub fn agreed_shift(found: &[f64]) -> Option<f64> {
    let mut sorted = found.to_vec();
    sorted.sort_by(f64::total_cmp);
    let median = *sorted.get(sorted.len() / 2)?;
    let close: Vec<f64> = sorted.iter().copied().filter(|d| (d - median).abs() <= AGREE).collect();
    if close.len() < 2.min(found.len()) || close.len() * 2 < found.len() {
        return None;
    }
    let shift = close.iter().sum::<f64>() / close.len() as f64;
    (shift.abs() >= MIN_MOVE && shift.abs() <= MAX_MOVE).then_some(shift)
}

/// Where the kill feed says each mark's kill is, relative to the mark (deaths
/// and kills it can't see give nothing).
fn feed_offsets(ffmpeg: &Path, clip: &Path, marks: &[f64]) -> Vec<f64> {
    let mut out = Vec::new();
    for &m in marks {
        let from = (m - BEFORE).max(0.0);
        let Ok(o) = Command::new(ffmpeg).args(feed_args(clip, from, m - from + AFTER)).background().output() else { continue };
        if let Some(at) = rise(&yellow_counts(&o.stdout)) {
            out.push(from + at - m);
        }
    }
    out
}

/// Checks one clip's marks against its video and moves them if they're off.
/// Returns how far they moved.
pub fn sync_clip(ffmpeg: &Path, root: &Path, clip: &Path) -> Option<f64> {
    let mut meta = clips::read_meta(root, clip);
    let marks = meta.marks.clone().filter(|m| !m.is_empty())?;
    let found = feed_offsets(ffmpeg, clip, &marks);
    let shift = agreed_shift(&found);
    let length = meta.duration_sec.unwrap_or(f64::MAX);
    if let Some(d) = shift {
        meta.marks = Some(marks.iter().map(|m| (m + d).clamp(0.0, length)).collect());
    }
    meta.marks_synced = Some(true);
    clips::write_meta(root, clip, &meta);
    let name = clip.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    crate::trail(&format!(
        "kill marks: {name}: {} of {} marks seen in the kill feed{}",
        found.len(),
        marks.len(),
        shift.map(|d| format!(", moved {d:+.2} s")).unwrap_or_default()
    ));
    shift
}

/// Your VALORANT clips with marks not checked yet, newest first.
pub fn unchecked(root: &Path) -> Vec<std::path::PathBuf> {
    clips::list(root)
        .into_iter()
        .filter(|c| c.kind == ClipKind::Mine && c.marks.as_ref().is_some_and(|m| !m.is_empty()))
        .map(|c| std::path::PathBuf::from(c.path))
        .filter(|p| clips::read_meta(root, p).marks_synced.is_none())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_when_a_row_comes_in() {
        // 2 s of nothing, then a row (about 130 yellow pixels) from 1.5 s.
        let counts: Vec<f64> = (0..90).map(|i| if i >= 45 { 130.0 } else { 3.0 }).collect();
        let at = rise(&counts).unwrap();
        assert!((at - 1.5).abs() < 0.05, "{at}");
        assert_eq!(rise(&[5.0; 90]), None, "no row, no rise");
    }

    #[test]
    fn moves_by_what_the_marks_agree_on() {
        // Measured on a real clip: three kills 0.667 s early, one mark caught the next kill.
        let d = agreed_shift(&[-0.667, -0.667, -0.667, 0.6]).unwrap();
        assert!((d + 0.667).abs() < 0.01, "{d}");
        assert_eq!(agreed_shift(&[0.033, 0.0, 0.033, 0.033]), None, "already on the kills");
        assert_eq!(agreed_shift(&[-0.5, 0.9]), None, "two marks that disagree");
        assert_eq!(agreed_shift(&[]), None);
        assert!(agreed_shift(&[-0.4]).is_some(), "a clip with one mark");
    }

    /// A real clip: CROSSPOV_MARKS_CLIP=<clip> CROSSPOV_MARKS=<comma-separated marks>.
    #[test]
    #[ignore = "needs a real VALORANT clip"]
    fn on_a_real_clip() {
        let (Ok(clip), Ok(marks)) = (std::env::var("CROSSPOV_MARKS_CLIP"), std::env::var("CROSSPOV_MARKS")) else { return };
        let marks: Vec<f64> = marks.split(',').filter_map(|m| m.trim().parse().ok()).collect();
        let ff = crate::ffmpeg::locate().expect("FFmpeg");
        let found = feed_offsets(&ff, Path::new(&clip), &marks);
        println!("offsets {found:?} -> shift {:?}", agreed_shift(&found));
    }
}
