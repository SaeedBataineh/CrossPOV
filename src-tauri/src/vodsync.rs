//! Reads how late a streamer's VOD is, from the VOD itself.
//!
//! A moment at match time `t` is at `offset + shift + t` in a streamer's VOD.
//! The shift (agent select and loading, plus their broadcast delay) is
//! otherwise a guess, or the scoreboard scanner's few-second estimate, and a
//! wrong one cuts the clip off the fight (seen: ~50 s early, all buy phase).
//!
//! The streamer's own kills show in their kill feed (top right) as rows with
//! a yellow edge, the same thing `marksync` looks for in your clips. So this
//! downloads a short stretch of their VOD around a few of their kills, finds
//! every moment a yellow row comes in, and picks the shift that puts the most
//! of their kills (from the match data) on one of those moments.

use std::{fs, path::Path, process::Command};

use crate::{ffmpeg::NoWindow, marksync, matches::MatchSummary};

/// Seconds looked at on each side of a kill: how far off the guess may be.
pub const REACH: f64 = 45.0;
/// Kills whose stretches of VOD are downloaded (spread over the match).
const KILLS_LOOKED_AT: usize = 3;
/// A kill is "seen" when a yellow row comes in this close to it.
const TOLERANCE: f64 = 0.5;
/// Kills that must agree on a shift before it's used.
const MIN_AGREE: usize = 2;
/// Why `measure` gave up when the VOD (still live) doesn't reach their kills yet.
pub const NOT_YET: &str = "the VOD doesn't have their kills yet";
/// VOD quality read: enough to see the kill feed, a third of source's size.
pub const FORMAT: &str = "best[height<=720]/best";

/// The streamer's kills, in seconds of match time.
pub fn kill_times(m: &MatchSummary, them: &str) -> Vec<f64> {
    let mut t: Vec<f64> = m.kills.iter().filter(|k| k.killer == them && k.victim != them).map(|k| k.at_ms as f64 / 1000.0).collect();
    t.sort_by(f64::total_cmp);
    t
}

/// Up to `KILLS_LOOKED_AT` kills spread over the match (first, middle, last
/// of those `usable`), as stretches of match time to look at, merged where
/// they overlap.
pub fn stretches(kills: &[f64], usable: impl Fn(f64) -> bool) -> Vec<(f64, f64)> {
    let k: Vec<f64> = kills.iter().copied().filter(|&t| usable(t)).collect();
    if k.is_empty() {
        return Vec::new();
    }
    let n = k.len();
    let mut picks: Vec<f64> = (0..KILLS_LOOKED_AT.min(n)).map(|i| k[if KILLS_LOOKED_AT.min(n) == 1 { 0 } else { i * (n - 1) / (KILLS_LOOKED_AT.min(n) - 1) }]).collect();
    picks.dedup();
    let mut out: Vec<(f64, f64)> = Vec::new();
    for t in picks {
        let (a, b) = ((t - REACH).max(0.0), t + REACH);
        match out.last_mut() {
            Some(last) if a <= last.1 => last.1 = last.1.max(b),
            _ => out.push((a, b)),
        }
    }
    out
}

/// Every moment (seconds into `counts`) a new yellow row comes in: a rise in
/// yellow pixels held for a fifth of a second, at least a second apart.
pub fn rises(counts: &[f64]) -> Vec<f64> {
    let n = 6;
    let mean = |s: &[f64]| if s.is_empty() { 0.0 } else { s.iter().sum::<f64>() / s.len() as f64 };
    let score: Vec<f64> = (0..counts.len()).map(|i| if i < n || i + n > counts.len() { 0.0 } else { mean(&counts[i..i + n]) - mean(&counts[i - n..i]) }).collect();
    let fps = marksync::FPS;
    let mut out = Vec::new();
    let mut i = 0;
    while i < score.len() {
        if score[i] > marksync::MIN_RISE {
            // The peak of this rise.
            let end = (i + fps as usize).min(score.len());
            let best = (i..end).max_by(|&a, &b| score[a].total_cmp(&score[b])).unwrap_or(i);
            out.push(best as f64 / fps);
            i = best + fps as usize;
        } else {
            i += 1;
        }
    }
    out
}

/// The correction to the guessed shift that puts the most kills on a yellow
/// row, if at least `MIN_AGREE` kills agree and no other correction does as
/// well. `seen`: per stretch, its start in match time (at the guessed shift)
/// and the rises found in it (seconds into it). `kills`: match times.
pub fn best_correction(kills: &[f64], seen: &[(f64, Vec<f64>)]) -> Option<f64> {
    let rises: Vec<f64> = seen.iter().flat_map(|(start, r)| r.iter().map(move |x| start + x)).collect();
    let score = |c: f64| -> Vec<f64> {
        kills.iter().filter_map(|&k| rises.iter().map(|&r| r - (k + c)).find(|d| d.abs() <= TOLERANCE)).collect()
    };
    let mut cands: Vec<(usize, f64)> = Vec::new();
    for &k in kills {
        for &r in &rises {
            let c = r - k;
            if c.abs() > REACH + 1.0 {
                continue;
            }
            let hits = score(c);
            // Refine: the middle of where the agreeing kills put it.
            let refined = c + hits.iter().sum::<f64>() / hits.len().max(1) as f64;
            cands.push((hits.len(), refined));
        }
    }
    cands.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.total_cmp(&b.1)));
    let &(n, c) = cands.first()?;
    if n < MIN_AGREE {
        return None;
    }
    // Another, different shift that fits as many kills: can't tell which.
    if cands.iter().any(|&(m, d)| m == n && (d - c).abs() > 2.0 * TOLERANCE) {
        return None;
    }
    Some(c)
}

/// Yellow-row moments in a downloaded stretch of VOD.
fn read_rises(ffmpeg: &Path, video: &Path, secs: f64) -> Vec<f64> {
    match Command::new(ffmpeg).args(marksync::feed_args(video, 0.0, secs)).background().output() {
        Ok(o) => rises(&marksync::yellow_counts(&o.stdout)),
        Err(_) => Vec::new(),
    }
}

/// Measures a streamer's shift. `guess`: the shift used so far; `offset`:
/// the VOD's `offset_sec`; `available`: seconds of VOD there are now;
/// `fetch(from, to, out)` downloads VOD seconds `from..to` to `out`.
/// Returns the measured shift, or why it couldn't be read.
#[allow(clippy::too_many_arguments)]
pub fn measure(
    m: &MatchSummary,
    them: &str,
    guess: f64,
    offset: f64,
    available: f64,
    ffmpeg: &Path,
    dir: &Path,
    fetch: &dyn Fn(f64, f64, &Path) -> Result<(), String>,
) -> Result<f64, String> {
    let kills = kill_times(m, them);
    if kills.len() < MIN_AGREE {
        return Err(format!("{} kills to line up by", kills.len()));
    }
    let at = |t: f64| offset + guess + t;
    let parts = stretches(&kills, |t| at(t - REACH) >= 0.0 && at(t + REACH) <= available);
    if parts.is_empty() {
        return Err(NOT_YET.into());
    }
    let _ = fs::create_dir_all(dir);
    let mut seen = Vec::new();
    for (i, &(a, b)) in parts.iter().enumerate() {
        let file = dir.join(format!("vodsync-{i}.mp4"));
        let got = fetch(at(a), at(b), &file).map(|()| read_rises(ffmpeg, &file, b - a));
        let _ = fs::remove_file(&file);
        seen.push((a, got?));
    }
    let inside: Vec<f64> = kills.iter().copied().filter(|&k| parts.iter().any(|&(a, b)| k >= a && k <= b)).collect();
    let c = best_correction(&inside, &seen).ok_or_else(|| {
        format!("{} of their kills, {} yellow rows: no shift fits", inside.len(), seen.iter().map(|s| s.1.len()).sum::<usize>())
    })?;
    Ok(guess + c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looks_at_kills_spread_over_the_match() {
        let k = [100.0, 110.0, 400.0, 900.0, 1500.0];
        assert_eq!(stretches(&k, |_| true), vec![(55.0, 145.0), (355.0, 445.0), (1455.0, 1545.0)]);
        assert_eq!(stretches(&k, |t| t < 500.0), vec![(55.0, 155.0), (355.0, 445.0)], "first, middle, last of what the VOD has");
        assert!(stretches(&k, |_| false).is_empty());
    }

    #[test]
    fn finds_each_new_row() {
        let mut c = vec![0.0; 300];
        for (i, v) in c.iter_mut().enumerate() {
            *v = if i >= 60 { 50.0 } else { 0.0 } + if i >= 200 { 50.0 } else { 0.0 };
        }
        let r = rises(&c);
        assert_eq!(r.len(), 2);
        assert!((r[0] - 2.0).abs() < 0.1 && (r[1] - 200.0 / 30.0).abs() < 0.1, "{r:?}");
        assert!(rises(&[10.0; 300]).is_empty());
    }

    #[test]
    fn picks_the_shift_most_kills_agree_on() {
        // Kills at 100, 130, 500; the VOD is 37.4 s later than guessed. Stretch
        // starts are match times at the guessed shift. Plus some noise rows.
        let kills = [100.0, 130.0, 500.0];
        let seen = vec![(55.0, vec![100.0 - 55.0 + 37.4, 130.0 - 55.0 + 37.3, 20.0]), (455.0, vec![500.0 - 455.0 + 37.5, 3.0])];
        let c = best_correction(&kills, &seen).unwrap();
        assert!((c - 37.4).abs() < 0.05, "{c}");
        assert_eq!(best_correction(&kills, &[(55.0, vec![12.0])]), None, "one row isn't enough");
        // Two kills 10 s apart and two rows 10 s apart, twice: ambiguous.
        let k2 = [100.0, 110.0];
        assert_eq!(best_correction(&k2, &[(55.0, vec![50.0, 60.0, 70.0])]), None);
    }
}
