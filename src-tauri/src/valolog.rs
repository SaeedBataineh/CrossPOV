//! VALORANT's own log (%LOCALAPPDATA%\VALORANT\Saved\Logs\ShooterGame*.log),
//! for where a match's clock falls on this PC's clock: the match data gives
//! kill and round times from its own zero, and recordings are on the PC's
//! clock. The log's times are UTC on the PC's clock, like the recordings.
//!
//! The lines used, kept in a small file of their own (`harvest`) so they
//! outlive VALORANT's log, which it rewrites each time it starts:
//! - "Loopstate changed from X to INGAME": the match began loading.
//! - "AShooterGameState::OnRoundEnded for round 'N'": round N's end, a fixed
//!   time before round N+1 starts (within 0.03 s in every round measured).

use std::{fs, path::Path};

use serde::{Deserialize, Serialize};

use crate::matches::MatchSummary;

/// The match clock starts about this long after VALORANT went in game, in a
/// match with rounds: 7.2-7.9 s over 6 competitive matches (from their
/// rounds, below)...
const INGAME_TO_CLOCK_MS: u64 = 7_500;
/// ...and in a deathmatch (one recording, see the tests).
const INGAME_TO_CLOCK_DEATHMATCH_MS: u64 = 9_000;
/// Round N+1 starts (its `start_ms`, when the barriers drop) this long after
/// the log's round N end: the 30 s buy phase and 0.18 s. Within 0.03 s in
/// every round of 6 competitive matches; the length itself from a recording
/// (the round timer and kill banners of a 4K on Haven, see the tests). The
/// first value, 31.7 s, borrowed from the deathmatch, drew kills 1.5 s late.
const ROUND_END_TO_NEXT_START_MS: u64 = 30_180;
/// Bumped when the constants change, so saved matches are worked out again.
pub const VERSION: u32 = 2;
/// Round ends that agree this closely are the same clock (a half's first
/// round, with a 45 s buy phase, comes out 15 s off and is left out).
const AGREE_MS: u64 = 1_000;
/// Fewer agreeing rounds than this: use the in-game time instead.
const MIN_ROUNDS: usize = 3;
/// VALORANT goes in game this long after the match data's start at most
/// (agent select plus loading; measured 20-122 s).
const MAX_INGAME_AFTER_MS: u64 = 240_000;
/// Times kept: two weeks.
const KEEP_MS: u64 = 14 * 24 * 3_600_000;
/// Logs are read again at most this often when a match needs them...
pub const REREAD_MS: u64 = 30_000;
/// ...and while playing, only to keep them (VALORANT rewrites its log each start).
pub const KEEP_EVERY_MS: u64 = 10 * 60_000;

/// What the log says about matches played on this PC (ms since 1970, PC clock).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timeline {
    pub ingame: Vec<u64>,
    /// (when, round index).
    pub round_ends: Vec<(u64, u32)>,
    /// When the logs were last read.
    pub read_ms: u64,
}

/// How the match clock's start was found.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Source {
    /// From when rounds ended (to about 0.03 s).
    Rounds,
    /// From when the match went in game (to about a second).
    InGame,
}

impl Source {
    pub fn label(self) -> &'static str {
        match self {
            Source::Rounds => "rounds",
            Source::InGame => "ingame",
        }
    }
}

/// The lines this module uses, from one log's text.
pub fn parse(text: &[u8]) -> Timeline {
    const LOOP: &[u8] = b"Loopstate changed from ";
    const ROUND: &[u8] = b"OnRoundEnded for round '";
    let mut t = Timeline::default();
    for line in text.split(|&b| b == b'\n') {
        let line = line.trim_ascii_end();
        if let Some(i) = find(line, ROUND) {
            let rest = &line[i + ROUND.len()..];
            let digits: Vec<u8> = rest.iter().copied().take_while(u8::is_ascii_digit).collect();
            let round = std::str::from_utf8(&digits).ok().and_then(|d| d.parse().ok());
            if let (Some(at), Some(round)) = (log_time(line), round) {
                t.round_ends.push((at, round));
            }
        } else if find(line, LOOP).is_some() && line.ends_with(b" to INGAME") {
            if let Some(at) = log_time(line) {
                t.ingame.push(at);
            }
        }
    }
    t
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// "[2026.11.29-01.17.36:424][284]..." → ms since 1970 (UTC).
fn log_time(line: &[u8]) -> Option<u64> {
    let stamp = std::str::from_utf8(line.get(1..24)?).ok()?;
    let fmt = time::macros::format_description!("[year].[month].[day]-[hour].[minute].[second]:[subsecond digits:3]");
    let t = time::PrimitiveDateTime::parse(stamp, fmt).ok()?.assume_utc();
    u64::try_from(t.unix_timestamp_nanos() / 1_000_000).ok()
}

impl Timeline {
    /// Adds another's times (no duplicates) and forgets those older than `KEEP_MS`.
    fn merge(&mut self, other: Timeline, now: u64) {
        let keep = |t: u64| t + KEEP_MS >= now;
        self.ingame.extend(other.ingame);
        self.ingame.retain(|&t| keep(t));
        self.ingame.sort_unstable();
        self.ingame.dedup();
        self.round_ends.extend(other.round_ends);
        self.round_ends.retain(|&(t, _)| keep(t));
        self.round_ends.sort_unstable();
        self.round_ends.dedup();
    }
}

/// Whether a file in VALORANT's log folder may have times not read yet. The
/// current log, always: VALORANT keeps it open, and Windows often doesn't
/// update an open file's modified time. Backups (closed when VALORANT
/// restarted) only if written since `since`.
fn worth_reading(name: &str, modified: impl FnOnce() -> Option<u64>, since: u64) -> bool {
    let name = name.to_ascii_lowercase();
    name == "shootergame.log" || (name.starts_with("shootergame-backup") && name.ends_with(".log") && modified().is_some_and(|t| t + 60_000 >= since))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Reads VALORANT's logs into the times kept at `store` (unless read in the
/// last `every_ms`) and returns them all. Run while playing too, so a match's
/// times are kept even after VALORANT has rewritten its log a few times.
pub fn harvest(store: &Path, every_ms: u64) -> Timeline {
    let mut kept: Timeline = fs::read(store).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let now = now_ms();
    if now.saturating_sub(kept.read_ms) < every_ms {
        return kept;
    }
    let Some(dir) = std::env::var_os("LOCALAPPDATA").map(|d| Path::new(&d).join("VALORANT").join("Saved").join("Logs")) else { return kept };
    let since = kept.read_ms;
    let mut found = Timeline::default();
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let modified = || e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
        if worth_reading(&e.file_name().to_string_lossy(), modified, since) {
            if let Ok(text) = fs::read(e.path()) {
                found.merge(parse(&text), now);
            }
        }
    }
    kept.merge(found, now);
    kept.read_ms = now;
    if let Some(parent) = store.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_vec(&kept) {
        let _ = fs::write(store, json);
    }
    kept
}

/// Where VALORANT is, by the last "Loopstate changed from X to Y" in its log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Loop {
    Menus,
    /// Agent select.
    Pregame,
    /// In a match (from loading in to the end screen).
    InGame,
}

/// The last loop state in `text`, if it has one.
pub fn last_loop(text: &[u8]) -> Option<Loop> {
    const LOOP: &[u8] = b"Loopstate changed from ";
    text.split(|&b| b == b'\n').rev().find_map(|line| {
        let line = line.trim_ascii_end();
        find(line, LOOP)?;
        if line.ends_with(b" to INGAME") {
            Some(Loop::InGame)
        } else if line.ends_with(b" to PREGAME") {
            Some(Loop::Pregame)
        } else if line.ends_with(b" to MENUS") {
            Some(Loop::Menus)
        } else {
            None
        }
    })
}

/// VALORANT's current log (the one it writes while running).
pub fn current_log() -> Option<std::path::PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|d| Path::new(&d).join("VALORANT").join("Saved").join("Logs").join("ShooterGame.log"))
}

/// Follows the current log as VALORANT writes it, reading only what's new
/// each time (the whole log once), for where the game is now.
#[derive(Debug, Default)]
pub struct LoopReader {
    offset: u64,
    state: Option<Loop>,
    /// When the log file was made: VALORANT makes it afresh each start.
    made: Option<std::time::SystemTime>,
}

impl LoopReader {
    /// The game's loop state now, or None when the log doesn't say (yet).
    pub fn read(&mut self, log: &Path) -> Option<Loop> {
        use std::io::{Read, Seek, SeekFrom};
        let Ok(mut f) = fs::File::open(log) else {
            *self = Self::default();
            return None;
        };
        let meta = f.metadata().ok();
        let len = meta.as_ref().map_or(0, |m| m.len());
        let made = meta.and_then(|m| m.created().ok());
        if len < self.offset || (made.is_some() && self.made.is_some() && made != self.made) {
            // Rewritten (VALORANT started again): read it from the top. (By
            // its date too: a new log already longer than the old one would
            // otherwise be read from the middle, missing the match start.)
            *self = Self::default();
        }
        self.made = made;
        let mut new = Vec::new();
        if f.seek(SeekFrom::Start(self.offset)).is_ok() && f.take(len - self.offset).read_to_end(&mut new).is_ok() {
            // Up to the last whole line; the rest is read next time.
            let whole = new.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
            if let Some(state) = last_loop(&new[..whole]) {
                self.state = Some(state);
            }
            self.offset += whole as u64;
        }
        self.state
    }
}

/// On this PC's clock, when `m`'s kill and round times count from, and how
/// that was found; None if the times kept don't have this match.
pub fn match_zero(m: &MatchSummary, t: &Timeline) -> Option<(u64, Source)> {
    let started = crate::autoclip::started_ms(m)?;
    let ingame = t.ingame.iter().copied().find(|&x| x + 30_000 >= started && x <= started + MAX_INGAME_AFTER_MS)?;
    let rough = ingame + if m.rounds.len() <= 1 { INGAME_TO_CLOCK_DEATHMATCH_MS } else { INGAME_TO_CLOCK_MS };
    // This match's round ends: after it went in game, before the next match did.
    let next_match = t.ingame.iter().copied().find(|&x| x > ingame).unwrap_or(u64::MAX);
    let until = (ingame + m.length_ms + 15 * 60_000).min(next_match);
    let mut estimates: Vec<u64> = t
        .round_ends
        .iter()
        .filter(|&&(at, _)| at > ingame && at < until)
        .filter_map(|&(at, n)| {
            let next = m.rounds.iter().find(|r| r.index == n + 1)?.start_ms?;
            (at + ROUND_END_TO_NEXT_START_MS).checked_sub(next)
        })
        // A wrong pairing (another match, a custom game) is far from the rough start.
        .filter(|&z| z.abs_diff(rough) <= 5_000)
        .collect();
    estimates.sort_unstable();
    let mid = estimates.get(estimates.len() / 2).copied().unwrap_or(rough);
    let agree: Vec<u64> = estimates.into_iter().filter(|z| z.abs_diff(mid) <= AGREE_MS).collect();
    if agree.len() >= MIN_ROUNDS {
        return Some((agree.iter().sum::<u64>() / agree.len() as u64, Source::Rounds));
    }
    Some((rough, Source::InGame))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_the_loop_state_as_the_log_grows() {
        let dir = std::env::temp_dir().join(format!("crosspov-loop-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let log = dir.join("ShooterGame.log");
        let mut r = LoopReader::default();
        assert_eq!(r.read(&log), None);
        fs::write(&log, "[2026.12.16-10.00.00:000][1]LogPlatformSessionManager: Loopstate changed from MENUS to PREGAME\n").unwrap();
        assert_eq!(r.read(&log), Some(Loop::Pregame));
        let mut text = fs::read_to_string(&log).unwrap();
        text += "[2026.12.16-10.01.00:000][2]LogPlatformSessionManager: Loopstate changed from PREGAME to INGAME\n";
        text += "[2026.12.16-10.01.01:000][3]LogCoreGameManager: Warning: RefreshPlayer invoked while loop state is not INGAME.\n";
        text += "[2026.12.16-10.01.02:000][4]half a li";
        fs::write(&log, &text).unwrap();
        assert_eq!(r.read(&log), Some(Loop::InGame));
        // Nothing new: the state stays.
        assert_eq!(r.read(&log), Some(Loop::InGame));
        text += "ne\n[2026.12.16-10.40.00:000][5]LogPlatformSessionManager: Loopstate changed from INGAME to MENUS\n";
        fs::write(&log, &text).unwrap();
        assert_eq!(r.read(&log), Some(Loop::Menus));
        // VALORANT started again and rewrote its log.
        fs::write(&log, "[2026.12.16-11.00.00:000][1]LogInit: started\n").unwrap();
        assert_eq!(r.read(&log), None);
        let _ = fs::remove_dir_all(&dir);
    }
    use crate::matches::MatchRound;

    const UTC_DAY: &str = "[2026.11.30-";

    fn line(time: &str, rest: &str) -> String {
        format!("{UTC_DAY}{time}][123]{rest}\r\n")
    }

    /// The real start of a competitive Bind match on 2026-11-30 (its log, and
    /// its match data's round starts).
    fn bind() -> (Vec<u8>, MatchSummary) {
        let mut log = String::new();
        log += &line("19.47.49:885", "LogPlatformSessionManager: Loopstate changed from PREGAME to INGAME"); // the match before
        log += &line("20.25.04:675", "LogShooterGameState: Warning: AShooterGameState::OnRoundEnded for round '19'");
        log += &line("20.38.40:507", "LogPlatformSessionManager: Loopstate changed from MENUS to PREGAME");
        log += &line("20.40.04:855", "LogPlatformSessionManager: Loopstate changed from PREGAME to INGAME");
        log += &line("20.40.05:000", "LogCoreGameManager: Warning: RefreshPlayer invoked while loop state is not INGAME.");
        for (time, n) in [("20.41.56:308", 0), ("20.43.01:738", 1), ("20.44.09:580", 2), ("20.45.37:347", 3), ("20.46.54:178", 4), ("20.48.35:276", 5)] {
            log += &line(time, &format!("LogShooterGameState: Warning: AShooterGameState::OnRoundEnded for round '{n}'"));
        }
        let starts = [55_069, 133_857, 199_295, 267_132, 354_876, 431_726, 532_822];
        let m = MatchSummary {
            started_at: "2026-11-30T20:38:18.279Z".into(),
            length_ms: 1_816_000,
            rounds: starts.iter().enumerate().map(|(i, &s)| MatchRound { index: i as u32, winner: None, start_ms: Some(s) }).collect(),
            ..Default::default()
        };
        (log.into_bytes(), m)
    }

    #[test]
    fn reads_the_lines_it_needs() {
        let (log, _) = bind();
        let t = parse(&log);
        assert_eq!(t.ingame.len(), 2);
        assert_eq!(t.ingame[1], 1_796_071_204_855, "2026-11-30 20:40:04.855 UTC");
        assert_eq!(t.round_ends.len(), 7);
        assert_eq!(t.round_ends[1], (1_796_071_316_308, 0));
        assert_eq!(t.round_ends[0].1, 19);
        assert_eq!(log_time(b"no time"), None);
    }

    #[test]
    fn rounds_give_the_match_clock_to_a_few_hundredths() {
        let (log, m) = bind();
        let t = parse(&log);
        let (zero, how) = match_zero(&m, &t).unwrap();
        assert_eq!(how, Source::Rounds);
        // Every round end puts it within 0.03 s of the rest.
        for (at, n) in t.round_ends.iter().filter(|r| r.1 < 6) {
            let next = m.rounds[*n as usize + 1].start_ms.unwrap();
            let one = at + ROUND_END_TO_NEXT_START_MS - next;
            assert!(one.abs_diff(zero) <= 30, "round {n}: {} ms off", one.abs_diff(zero));
        }
        // About 9 s after it went in game, as the in-game time alone says.
        assert!(zero.abs_diff(1_796_071_204_855 + INGAME_TO_CLOCK_MS) < 500);
    }

    #[test]
    fn in_game_time_alone_without_rounds() {
        let (log, mut m) = bind();
        let mut t = parse(&log);
        t.round_ends.retain(|r| r.1 >= 19); // only the match before's
        assert_eq!(match_zero(&m, &t), Some((1_796_071_204_855 + INGAME_TO_CLOCK_MS, Source::InGame)));
        // A deathmatch has one round: the in-game time.
        m.rounds.truncate(1);
        assert_eq!(match_zero(&m, &parse(&log)).map(|z| z.1), Some(Source::InGame));
        // Not in the log at all.
        m.started_at = "2026-12-24T10:00:00Z".into();
        assert_eq!(match_zero(&m, &parse(&log)), None);
    }

    #[test]
    fn a_halfs_first_round_is_left_out() {
        let (log, mut m) = bind();
        // Round 3 had a 45 s buy phase: it starts 15 s later after round 2's end.
        m.rounds[3].start_ms = Some(267_132 + 15_000);
        let (zero, how) = match_zero(&m, &parse(&log)).unwrap();
        let (before, _) = match_zero(&bind().1, &parse(&log)).unwrap();
        assert_eq!(how, Source::Rounds);
        assert!(zero.abs_diff(before) <= 20, "{} ms", zero.abs_diff(before));
    }

    #[test]
    fn reads_the_open_log_whatever_its_date() {
        let since = 1_000_000_000;
        assert!(worth_reading("ShooterGame.log", || Some(1), since), "open: its date can be stale");
        assert!(worth_reading("ShooterGame-backup-2026.11.30-05.44.10.log", || Some(since + 1), since));
        assert!(!worth_reading("ShooterGame-backup-2026.11.29-03.41.21.log", || Some(since - 120_000), since), "read before");
        assert!(!worth_reading("cef3.log", || Some(since + 1), since));
    }

    #[test]
    fn keeps_two_weeks_without_duplicates() {
        let now = 2_000_000_000_000;
        let mut kept = Timeline { ingame: vec![now - KEEP_MS - 1, now - 10], round_ends: vec![(now - 5, 0)], read_ms: 0 };
        kept.merge(Timeline { ingame: vec![now - 10, now - 1], round_ends: vec![(now - 5, 0), (now - 4, 1)], read_ms: 0 }, now);
        assert_eq!(kept.ingame, vec![now - 10, now - 1]);
        assert_eq!(kept.round_ends, vec![(now - 5, 0), (now - 4, 1)]);
    }

    /// A real 4K on Haven (2026-12-01, round 20), an auto-clip 49.65 s long
    /// ending at 1_796_168_421_336 ms. In the video, the round timer turns
    /// 1:22 at 9.5 s (17 s into the round) and the kill banners come 0.1 s
    /// after kills at 9.5, 11.8, 24.1 and 42.1 s. With 31.7 s, the first
    /// constant, the marks were all 1.52 s late.
    #[test]
    fn haven_4k_marks_land_on_its_kills() {
        let mut log = String::new();
        log += &line("23.12.24:011", "LogPlatformSessionManager: Loopstate changed from PREGAME to INGAME").replace("11.30", "12.01");
        for (time, n) in [("23.13.56:514", 0), ("23.15.12:110", 1), ("23.16.18:710", 2), ("23.17.35:152", 3), ("23.18.50:430", 4), ("23.19.55:667", 5)] {
            log += &line(time, &format!("LogShooterGameState: Warning: AShooterGameState::OnRoundEnded for round '{n}'")).replace("11.30", "12.01");
        }
        let starts = [55_060, 114_825, 190_418, 257_010, 333_455, 408_734, 473_982];
        let m = MatchSummary {
            started_at: "2026-12-01T23:11:12.544Z".into(),
            length_ms: 1_700_000,
            rounds: starts.iter().enumerate().map(|(i, &s)| MatchRound { index: i as u32, winner: None, start_ms: Some(s) }).collect(),
            ..Default::default()
        };
        let (zero, how) = match_zero(&m, &parse(log.as_bytes())).unwrap();
        assert_eq!(how, Source::Rounds);
        let clip_start = 1_796_168_421_336 - 49_650;
        // Your kills (match clock ms), and where the video shows them (s into the clip).
        for (kill, seen) in [(1_629_295, 9.49), (1_631_553, 11.75), (1_643_873, 24.06), (1_661_940, 42.13)] {
            let mark = (zero + kill - clip_start) as f64 / 1000.0;
            assert!((mark - seen).abs() < 0.2, "mark at {mark} s, kill at {seen} s");
        }
    }

    /// A real deathmatch on Bind (2026-11-29). In the recording, you died to
    /// Astra 26.6 s into a clip cut from 1_795_988_974_932 ms (death screen
    /// between frames at 26.5 and 26.8 s; the clip itself began up to 0.63 s
    /// earlier, at a keyframe). The match data has that death at 114.541 s.
    #[test]
    fn kill_times_land_where_the_recording_shows_them() {
        let log = line("21.47.57:659", "LogPlatformSessionManager: Loopstate changed from MENUS to INGAME").replace("11.30", "11.29");
        let m = MatchSummary {
            started_at: "2026-11-29T21:47:37.022Z".into(),
            length_ms: 433_951,
            rounds: vec![MatchRound { index: 0, winner: None, start_ms: Some(42_327) }],
            ..Default::default()
        };
        let (zero, how) = match_zero(&m, &parse(log.as_bytes())).unwrap();
        assert_eq!(how, Source::InGame);
        let seen = 1_795_988_974_932 + 26_600;
        let death = zero + 114_541;
        assert!(death.abs_diff(seen) < 700, "{} ms off", death.abs_diff(seen));
        assert!((crate::autoclip::started_ms(&m).unwrap() + 78_000 + 114_541).abs_diff(seen) > 45_000, "the old fixed 78 s was 48 s off");
    }
}
