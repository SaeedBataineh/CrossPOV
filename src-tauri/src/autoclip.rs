//! Auto-clips (VALORANT): while you play, the recorder also writes
//! everything to disk in 5-minute pieces (same encoder, no extra load).
//! When a match's data comes in, your multikills (the kill counts chosen in
//! Settings, per round) are cut out of the pieces without re-encoding,
//! named ("Ascent · Jett · Round 7 · 3K"), and the pieces are deleted.
//! The clips you saved with the hotkey during that match get the same kind
//! of name.
//!
//! Times: the match data gives each kill's time from its own clock zero;
//! each piece's start is when its file was made. Where that zero falls on
//! this PC's clock is saved with the match (see valolog.rs).

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use crate::{
    clips::{self, ClipInfo, ClipKind, ClipMeta, MY_CLIPS},
    ffmpeg::{self, NoWindow},
    games::Game,
    matches::{find_me, MatchSummary},
    settings::{Container, Settings},
};

pub const VALORANT_EXE: &str = "VALORANT-Win64-Shipping.exe";
/// Seconds of the clip before the round's first kill and after its last
/// (loading takes a little longer or shorter from match to match).
const BEFORE_MS: u64 = 10_000;
const AFTER_MS: u64 = 6_000;
/// Without VALORANT's log, a guess from the match data's start (about when
/// the match was found). Agent select and loading make the real gap 70-130 s
/// in competitive (median of those 7: 123 s), about 30 s without agent select.
const GUESS_LATE_MS: u64 = 115_000;
const GUESS_LATE_NO_AGENT_SELECT_MS: u64 = 30_000;
/// Room the pieces need to start: 45 minutes at the bitrate, plus this.
const SPARE_BYTES: u64 = 2_000_000_000;
/// Once recording, it only stops below this (its own pieces use space, and
/// stopping mid-match would lose the rest of the match's auto-clips).
const LAST_BYTES: u64 = 2_000_000_000;
/// Pieces are deleted after this long even if no match data came.
const KEEP_PIECES: Duration = Duration::from_secs(3 * 3600);

pub fn session_dir(work: &Path) -> PathBuf {
    work.join("session")
}

/// Where the recorder should write the pieces now, if at all: auto-clip on,
/// playing VALORANT, and room on the drive. `recording`: it already is (then
/// it only stops when the drive is nearly full).
pub fn wanted_session(work: &Path, settings: &Settings, game: Option<&Game>, recording: bool) -> Option<PathBuf> {
    let valorant = game.is_some_and(|g| g.exe.eq_ignore_ascii_case(VALORANT_EXE));
    if !(settings.auto_clip && (!settings.auto_clip_kills.is_empty() || settings.auto_clip_clutches) && valorant) {
        return None;
    }
    let need = if recording { LAST_BYTES } else { needed_bytes(ffmpeg::bitrate_kbps(settings)) };
    match free_bytes(work) {
        Some(free) if free < need => {
            if !recording || free < LAST_BYTES {
                note_low_space(free, need);
            }
            None
        }
        _ => Some(session_dir(work)),
    }
}

/// 45 minutes at `kbps` (video and sound), plus spare room.
fn needed_bytes(kbps: u32) -> u64 {
    (u64::from(kbps) + 320) * 1000 / 8 * 45 * 60 + SPARE_BYTES
}

/// Says (once in a while) why the match isn't recorded.
fn note_low_space(free: u64, need: u64) {
    use std::sync::Mutex;
    use std::time::Instant;
    static SAID: Mutex<Option<Instant>> = Mutex::new(None);
    let mut said = SAID.lock().unwrap_or_else(|e| e.into_inner());
    if said.is_none_or(|t| t.elapsed() > Duration::from_secs(1800)) {
        *said = Some(Instant::now());
        crate::trail(&format!("auto-clip: {:.1} GB free, needs {:.1} GB: not recording the match for auto-clips", free as f64 / 1e9, need as f64 / 1e9));
    }
}

/// Free space on `path`'s drive (looked up at most every minute).
fn free_bytes(path: &Path) -> Option<u64> {
    use std::sync::Mutex;
    use std::time::Instant;
    static LAST: Mutex<Option<(Instant, Option<u64>)>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, free)) = *last {
        if at.elapsed() < Duration::from_secs(60) {
            return free;
        }
    }
    let disks = sysinfo::Disks::new_with_refreshed_list().ok();
    let free = disks
        .iter()
        .flat_map(|d| d.iter())
        .filter(|d| path.starts_with(d.mount_point()))
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| d.available_space());
    *last = Some((Instant::now(), free));
    free
}

/// A recorded piece and the wall-clock time it covers (ms since 1970).
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub path: PathBuf,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// One multikill or clutch to clip (wall-clock ms), and its round (1 = first).
#[derive(Debug, Clone, PartialEq)]
pub struct Moment {
    pub round: u32,
    pub kills: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    /// A clutch round: "1v3".
    pub clutch: Option<String>,
}

impl Moment {
    /// For the file name and log: "3K", "1v3", "1v4_ACE".
    pub fn label(&self) -> String {
        match (&self.clutch, self.kills) {
            (Some(c), k) if k >= 2 => format!("{c}_{}", kills_label(k)),
            (Some(c), _) => c.clone(),
            (None, k) => kills_label(k),
        }
    }
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The pieces, oldest first. Each starts when its file was made and ends
/// when it was last written (or where the next starts, if that's sooner:
/// the last piece of one play session must not seem to run into the next).
pub fn pieces(dir: &Path) -> Vec<Piece> {
    let mut files: Vec<(PathBuf, u64, u64)> = fs::read_dir(dir)
        .map(|it| {
            it.flatten()
                .filter(|e| e.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("mkv")))
                .filter_map(|e| {
                    let m = e.metadata().ok()?;
                    let modified = ms(m.modified().ok()?);
                    Some((e.path(), m.created().map(ms).unwrap_or(modified), modified))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by_key(|f| f.1);
    let starts: Vec<u64> = files.iter().map(|f| f.1).collect();
    files
        .into_iter()
        .enumerate()
        .map(|(i, (path, start, modified))| Piece { path, start_ms: start, end_ms: starts.get(i + 1).copied().map_or(modified, |next| next.min(modified)).max(start) })
        .collect()
}

/// The match's start, ms since 1970.
pub(crate) fn started_ms(m: &MatchSummary) -> Option<u64> {
    let t = time::OffsetDateTime::parse(&m.started_at, &time::format_description::well_known::Rfc3339).ok()?;
    Some((t.unix_timestamp_nanos() / 1_000_000) as u64)
}

/// A guess at when the match clock starts on this PC's clock, for a match
/// VALORANT's log didn't have (the frontend's `clockZero` guesses the same).
pub fn guess_zero(m: &MatchSummary) -> Option<u64> {
    // Deathmatch has no agent select (and one "round").
    Some(started_ms(m)? + if m.rounds.len() <= 1 { GUESS_LATE_NO_AGENT_SELECT_MS } else { GUESS_LATE_MS })
}

/// Your rounds with a kill count in `wanted` (e.g. [3, 4, 5]). `start`: the
/// match clock's zero on this PC's clock (`clock_zero`).
pub fn multikills(m: &MatchSummary, me: &str, wanted: &[u32], start: u64) -> Vec<Moment> {
    let mut rounds: BTreeMap<u32, Vec<u64>> = BTreeMap::new();
    for k in m.kills.iter().filter(|k| k.killer == me && k.victim != me) {
        rounds.entry(k.round).or_default().push(k.at_ms);
    }
    rounds
        .into_iter()
        .filter(|(_, times)| wanted.contains(&(times.len().min(5) as u32)))
        .map(|(round, times)| {
            let (first, last) = (times.iter().min().copied().unwrap_or(0), times.iter().max().copied().unwrap_or(0));
            Moment { round: round + 1, kills: times.len().min(5) as u32, start_ms: (start + first).saturating_sub(BEFORE_MS), end_ms: start + last + AFTER_MS, clutch: None }
        })
        .collect()
}

/// What to auto-clip, per the settings: your multikills and your clutches
/// (a round that's both is one clip, covering both).
pub fn moments(m: &MatchSummary, me: &str, settings: &Settings, start: u64) -> Vec<Moment> {
    let mut out = multikills(m, me, &settings.auto_clip_kills, start);
    if settings.auto_clip_clutches {
        for c in crate::clutch::clutches(m, me, settings.clutch_won_only) {
            let (from, to) = (start + c.start_ms, start + c.end_ms);
            match out.iter_mut().find(|x| x.round == c.round + 1) {
                Some(x) => {
                    x.start_ms = x.start_ms.min(from);
                    x.end_ms = x.end_ms.max(to);
                    x.clutch = Some(c.label());
                }
                None => out.push(Moment { round: c.round + 1, kills: c.kills.min(5), start_ms: from, end_ms: to, clutch: Some(c.label()) }),
            }
        }
        out.sort_by_key(|x| x.round);
    }
    out
}

/// The round (1 = first) being played at wall-clock `at`.
pub fn round_at(m: &MatchSummary, start: u64, at: u64) -> Option<u32> {
    if at < start || at > start + m.length_ms + 60_000 {
        return None;
    }
    let t = at - start;
    m.rounds.iter().filter(|r| r.start_ms.is_some_and(|s| s <= t)).map(|r| r.index + 1).max().or(Some(1))
}

/// Seconds into a clip where `me` got a kill or died, for the editor's kill
/// marks (the same ones it works out from the match: see src/lib/pairs.ts).
/// `end_ms`: when the clip ends on this PC's clock; `length`: its seconds.
pub fn kill_marks(m: &MatchSummary, me: &str, zero: u64, end_ms: u64, length: f64) -> Vec<f64> {
    let start = end_ms as f64 - length * 1000.0;
    let mut marks: Vec<f64> = m.kills
        .iter()
        .filter(|k| k.killer == me || k.victim == me)
        .map(|k| ((zero + k.at_ms) as f64 - start) / 1000.0)
        .filter(|t| (0.0..=length).contains(t))
        .collect();
    marks.sort_by(f64::total_cmp);
    marks
}

/// "3K", "4K", "ACE".
pub fn kills_label(kills: u32) -> String {
    if kills >= 5 { "ACE".into() } else { format!("{kills}K") }
}

/// Where a file's own timestamps start (ffmpeg's "start: 0.000000").
fn start_of(ffmpeg: &Path, file: &Path) -> f64 {
    let out = Command::new(ffmpeg).arg("-hide_banner").arg("-i").arg(file).no_window().output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stderr).into_owned()).unwrap_or_default();
    text.split("start: ").nth(1).and_then(|s| s.split(',').next()).and_then(|s| s.trim().parse().ok()).unwrap_or(0.0)
}

/// The concat list taking [from, to] (wall ms) out of `pieces`, or None if
/// they don't cover it.
fn cut_list(pieces: &[Piece], from: u64, to: u64, start_of: &mut dyn FnMut(&Path) -> f64) -> Option<String> {
    let used: Vec<&Piece> = pieces.iter().filter(|p| p.end_ms > from && p.start_ms < to).collect();
    if used.is_empty() || used[0].start_ms > from + 2_000 || used.last()?.end_ms + 2_000 < to {
        return None;
    }
    let mut list = String::new();
    for p in used {
        let zero = start_of(&p.path);
        let inp = from.saturating_sub(p.start_ms) as f64 / 1000.0 + zero;
        let out = (to.min(p.end_ms) - p.start_ms) as f64 / 1000.0 + zero;
        let path = p.path.to_string_lossy().replace('\\', "/").replace('\'', "'\\''");
        list.push_str(&format!("file '{path}'\ninpoint {inp:.3}\noutpoint {out:.3}\n"));
    }
    Some(list)
}

/// After a match: clips your multikills, names your hotkey clips from it,
/// and deletes the pieces it no longer needs. Returns the new clips.
pub fn after_match(m: &MatchSummary, settings: &Settings, work: &Path, clip_root: &Path, ffmpeg: &Path) -> Vec<ClipInfo> {
    let Some(me) = find_me(m, &settings.riot_id) else { return Vec::new() };
    let (me_id, agent) = (me.puuid.clone(), me.agent.clone());
    let existing = clips::list(clip_root);
    // Saved with the match (the same start the editor's kill marks use).
    let Some(zero) = m.clock_zero_ms.or_else(|| guess_zero(m)) else { return Vec::new() };
    crate::trail(&format!(
        "auto-clip: match clock starts {:.2} s after the match data's start ({})",
        zero.saturating_sub(started_ms(m).unwrap_or(zero)) as f64 / 1000.0,
        match m.clock_source.as_deref() {
            Some("rounds") => "from when rounds ended, in VALORANT's log",
            Some("ingame") => "from when the match began, in VALORANT's log",
            _ => "guessed: VALORANT's log didn't have this match",
        }
    ));
    name_hotkey_clips(m, zero, &me_id, &agent, clip_root, &existing);

    let mut made = Vec::new();
    let dir = session_dir(work);
    let all = pieces(&dir);
    if settings.auto_clip && !all.is_empty() {
        for moment in moments(m, &me_id, settings, zero) {
            let done = existing.iter().any(|c| c.match_id.as_deref() == Some(m.id.as_str()) && c.round == Some(moment.round) && c.kills.is_some());
            if done {
                continue;
            }
            match clip_moment(m, &moment, &me_id, &agent, &all, settings, clip_root, ffmpeg) {
                Ok(clip) => {
                    crate::trail(&format!("auto-clip: Round {} {} on {}", moment.round, moment.label(), m.map));
                    made.push(clip);
                }
                Err(e) => crate::trail(&format!("auto-clip: Round {} {}: {e}", moment.round, moment.label())),
            }
        }
    }
    // Done with this match: its pieces (and older ones) go.
    let end = zero + m.length_ms;
    for p in all.iter().filter(|p| p.end_ms <= end) {
        let _ = fs::remove_file(&p.path);
    }
    if !made.is_empty() && settings.prune_oldest {
        clips::prune(clip_root, settings.storage_limit_gb);
    }
    made
}

fn clip_moment(m: &MatchSummary, moment: &Moment, me: &str, agent: &str, pieces: &[Piece], settings: &Settings, clip_root: &Path, ffmpeg: &Path) -> Result<ClipInfo, String> {
    let mut zero = |p: &Path| start_of(ffmpeg, p);
    let list = cut_list(pieces, moment.start_ms, moment.end_ms, &mut zero).ok_or("not recorded (CrossPOV wasn't recording then)")?;
    // The times used, to check the clip lines up: the match's start, where
    // the clip starts on this PC's clock, and the cut list.
    let clock = |ms: u64| {
        time::OffsetDateTime::from_unix_timestamp((ms / 1000) as i64)
            .ok()
            .map(|t| t.to_offset(time::UtcOffset::current_local_offset().unwrap_or(time::UtcOffset::UTC)))
            .and_then(|t| t.format(time::macros::format_description!("[hour]:[minute]:[second]")).ok())
            .unwrap_or_default()
    };
    let first_round = m.rounds.iter().find(|r| r.index == 0).and_then(|r| r.start_ms).unwrap_or(0);
    crate::trail(&format!(
        "auto-clip: R{} times: match start {} (round 1 at +{} s), clip {}-{}, {}",
        moment.round,
        clock(started_ms(m).unwrap_or(0)),
        first_round / 1000,
        clock(moment.start_ms),
        clock(moment.end_ms),
        list.replace('\n', " ").chars().take(240).collect::<String>()
    ));
    let dir = clip_root.join(MY_CLIPS);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let when = time::OffsetDateTime::from_unix_timestamp((moment.start_ms / 1000) as i64)
        .ok()
        .map(|t| t.to_offset(time::UtcOffset::current_local_offset().unwrap_or(time::UtcOffset::UTC)))
        .and_then(|t| t.format(time::macros::format_description!("[year]-[month]-[day]_[hour]-[minute]-[second]")).ok())
        .unwrap_or_default();
    let ext = if settings.format == Container::Mkv { "mkv" } else { "mp4" };
    let out = dir.join(format!("Clip_{when}_R{}_{}.{ext}", moment.round, moment.label()));
    let list_file = dir.join(format!(".autoclip-{}.txt", std::process::id()));
    fs::write(&list_file, list).map_err(|e| e.to_string())?;
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i"].iter().map(|s| s.to_string()).collect();
    args.push(list_file.to_string_lossy().into_owned());
    args.extend(["-map", "0", "-c", "copy", "-avoid_negative_ts", "make_zero"].iter().map(|s| s.to_string()));
    if ext == "mp4" {
        args.extend(["-movflags", "+faststart"].iter().map(|s| s.to_string()));
    }
    args.push(out.to_string_lossy().into_owned());
    let res = Command::new(ffmpeg).args(&args).no_window().output();
    let _ = fs::remove_file(&list_file);
    let res = res.map_err(|e| e.to_string())?;
    if !res.status.success() || fs::metadata(&out).map(|m| m.len()).unwrap_or(0) == 0 {
        let _ = fs::remove_file(&out);
        return Err(String::from_utf8_lossy(&res.stderr).trim().chars().take(300).collect());
    }
    let thumb = clips::thumb_path(clip_root, &out);
    if let Some(d) = thumb.parent() {
        let _ = fs::create_dir_all(d);
    }
    let _ = Command::new(ffmpeg).args(ffmpeg::thumbnail_args(&out, &thumb)).no_window().output();
    // Cut without re-encoding, the clip starts at the keyframe before
    // `start_ms` (up to 2 s earlier) and ends at `end_ms`: its real length
    // says where it starts, so the editor's kill marks land on the kills.
    let asked = (moment.end_ms - moment.start_ms) as f64 / 1000.0;
    let length = ffmpeg::media_duration(ffmpeg, &out).filter(|&d| d >= asked - 0.5 && d <= asked + 10.0).unwrap_or(asked);
    let meta = ClipMeta {
        duration_sec: Some(length),
        round: Some(moment.round),
        map: Some(m.map.clone()),
        match_id: Some(m.id.clone()),
        game: Some("VALORANT".into()),
        agent: Some(agent.to_string()),
        moment: moment.clutch.as_ref().map(|c| format!("{c} clutch")),
        kills: Some(moment.kills),
        marks: m.clock_zero_ms.or_else(|| guess_zero(m)).map(|zero| kill_marks(m, me, zero, moment.end_ms, length)),
        ..ClipMeta::default()
    };
    clips::write_meta(clip_root, &out, &meta);
    // The clip's date is when it happened, not when it was cut.
    if let Ok(f) = fs::File::options().write(true).open(&out) {
        let _ = f.set_modified(UNIX_EPOCH + Duration::from_millis(moment.end_ms));
    }
    clips::info(clip_root, &out, ClipKind::Mine).ok_or_else(|| "the clip wasn't saved".into())
}

/// Your hotkey clips saved during the match get its map, your agent, the
/// round and your kill marks (like auto-clips).
fn name_hotkey_clips(m: &MatchSummary, zero: u64, me: &str, agent: &str, clip_root: &Path, existing: &[ClipInfo]) {
    for c in existing.iter().filter(|c| c.kind == ClipKind::Mine && c.match_id.is_none() && c.made_ms.is_none()) {
        // A clip ends when it's saved: the moment is just before.
        let Some(round) = round_at(m, zero, c.created_ms.saturating_sub(5_000)) else { continue };
        let path = Path::new(&c.path);
        let mut meta = clips::read_meta(clip_root, path);
        meta.map = Some(m.map.clone());
        meta.round = Some(round);
        meta.match_id = Some(m.id.clone());
        meta.agent = Some(agent.to_string());
        if let Some(length) = c.duration_sec {
            meta.marks = Some(kill_marks(m, me, zero, c.created_ms, length));
        }
        clips::write_meta(clip_root, path, &meta);
    }
}

/// Deletes pieces nothing will need (over 3 hours old). Returns the bytes freed.
pub fn prune(work: &Path) -> u64 {
    let now = ms(SystemTime::now());
    let mut freed = 0;
    for p in pieces(&session_dir(work)) {
        if now.saturating_sub(p.end_ms) > KEEP_PIECES.as_millis() as u64 {
            let size = fs::metadata(&p.path).map(|m| m.len()).unwrap_or(0);
            if fs::remove_file(&p.path).is_ok() {
                freed += size;
            }
        }
    }
    freed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::matches::{MatchKill, MatchPlayer, MatchRound};

    fn kill(round: u32, at_ms: u64, killer: &str) -> MatchKill {
        MatchKill { round, at_ms, in_round_ms: 0, killer: killer.into(), victim: "x".into(), weapon: None }
    }

    fn game() -> MatchSummary {
        MatchSummary {
            id: "m1".into(),
            map: "Ascent".into(),
            started_at: "2026-11-28T10:00:00Z".into(),
            length_ms: 30 * 60_000,
            rounds: vec![
                MatchRound { index: 0, winner: None, start_ms: Some(0) },
                MatchRound { index: 1, winner: None, start_ms: Some(100_000) },
                MatchRound { index: 2, winner: None, start_ms: Some(200_000) },
            ],
            kills: vec![
                kill(0, 20_000, "me"),
                kill(0, 25_000, "me"),
                kill(1, 120_000, "me"),
                kill(1, 121_000, "me"),
                kill(1, 130_000, "me"),
                kill(1, 131_000, "other"),
                kill(2, 210_000, "me"),
            ],
            players: vec![MatchPlayer { puuid: "me".into(), name: "Me".into(), tag: "1".into(), agent: "Jett".into(), ..Default::default() }],
            ..Default::default()
        }
    }

    #[test]
    fn room_needed_follows_the_bitrate() {
        let gb = |b: u64| b as f64 / 1e9;
        assert!((gb(needed_bytes(25_000)) - 10.5).abs() < 0.2, "25 Mbps: {}", gb(needed_bytes(25_000)));
        assert!((gb(needed_bytes(50_000)) - 19.0).abs() < 0.2, "50 Mbps: {}", gb(needed_bytes(50_000)));
    }

    #[test]
    fn finds_the_chosen_multikills() {
        let m = game();
        let start = guess_zero(&m).unwrap();
        let three = multikills(&m, "me", &[3, 4, 5], start);
        assert_eq!(three, vec![Moment { round: 2, kills: 3, start_ms: start + 120_000 - BEFORE_MS, end_ms: start + 130_000 + AFTER_MS, clutch: None }]);
        let twos: Vec<u32> = multikills(&m, "me", &[2], start).iter().map(|k| k.round).collect();
        assert_eq!(twos, vec![1], "round 1's 2K only");
        assert!(multikills(&m, "me", &[], start).is_empty());
        assert_eq!(kills_label(5), "ACE");
        assert_eq!(kills_label(3), "3K");
    }

    #[test]
    fn a_clutch_round_is_one_clip_with_its_multikill() {
        let p = |id: &str, team: &str| MatchPlayer { puuid: id.into(), team: team.into(), ..Default::default() };
        let k = |round: u32, at_ms: u64, killer: &str, victim: &str| MatchKill { round, at_ms, in_round_ms: 0, killer: killer.into(), victim: victim.into(), weapon: None };
        let mut m = game();
        m.players = vec![p("me", "Blue"), p("a1", "Blue"), p("e1", "Red"), p("e2", "Red"), p("e3", "Red")];
        m.rounds.iter_mut().for_each(|r| r.winner = Some("Blue".into()));
        // Round 2: a1 falls (1v3), then your 3K. Round 3: a1 falls (1v3), one kill, round won.
        m.kills = vec![
            k(1, 110_000, "e1", "a1"),
            k(1, 120_000, "me", "e1"),
            k(1, 121_000, "me", "e2"),
            k(1, 130_000, "me", "e3"),
            k(2, 205_000, "e1", "a1"),
            k(2, 210_000, "me", "e1"),
        ];
        let zero = 1_000_000;
        let s = Settings::default();
        let got = moments(&m, "me", &s, zero);
        assert_eq!(got.len(), 2);
        assert_eq!((got[0].round, got[0].label(), got[0].start_ms, got[0].end_ms), (2, "1v3_3K".to_string(), zero + 105_000, zero + 136_000));
        assert_eq!((got[1].round, got[1].label(), got[1].kills), (3, "1v3".to_string(), 1));
        let off = Settings { auto_clip_clutches: false, ..Settings::default() };
        assert_eq!(moments(&m, "me", &off, zero).iter().map(|x| x.label()).collect::<Vec<_>>(), ["3K"]);
    }

    #[test]
    fn knows_the_round_at_a_time() {
        let m = game();
        let start = guess_zero(&m).unwrap();
        assert_eq!(round_at(&m, start, start + 50_000), Some(1));
        assert_eq!(round_at(&m, start, start + 150_000), Some(2));
        assert_eq!(round_at(&m, start, start + 250_000), Some(3));
        assert_eq!(round_at(&m, start, start - 1_000), None, "before the match");
        assert_eq!(round_at(&m, start, start + 3_600_000), None, "long after");
    }

    #[test]
    fn guesses_without_valorants_log() {
        let m = game();
        let started = started_ms(&m).unwrap();
        assert_eq!(guess_zero(&m), Some(started + GUESS_LATE_MS));
        let dm = MatchSummary { rounds: vec![MatchRound { index: 0, winner: None, start_ms: Some(42_000) }], ..game() };
        assert_eq!(guess_zero(&dm), Some(started + GUESS_LATE_NO_AGENT_SELECT_MS), "deathmatch: no agent select");
    }

    /// The real deathmatch in valolog.rs's tests: its 6 kills (49.9-99.6 s)
    /// are all in the clip made of them.
    #[test]
    fn kill_marks_are_your_kills_and_deaths_inside_the_clip() {
        let mut m = game();
        m.kills.push(MatchKill { round: 1, at_ms: 125_000, in_round_ms: 0, killer: "enemy".into(), victim: "me".into(), weapon: None });
        m.kills.push(MatchKill { round: 1, at_ms: 126_000, in_round_ms: 0, killer: "enemy".into(), victim: "mate".into(), weapon: None });
        let zero = 1_000_000;
        // A 60 s clip ending 130 s into the match: kills at 120, 121, 130 and the death at 125.
        let marks = kill_marks(&m, "me", zero, zero + 130_000, 60.0);
        assert_eq!(marks, vec![50.0, 51.0, 55.0, 60.0]);
        assert!(kill_marks(&m, "me", zero, zero + 10_000, 5.0).is_empty(), "nothing in the clip");
    }

    #[test]
    fn a_multikill_clip_has_its_kills() {
        let zero = 1_795_988_886_659;
        let mut m = game();
        m.kills = [49_910, 67_153, 72_235, 87_165, 94_543, 99_617].iter().map(|&t| kill(0, t, "me")).collect();
        let clip = &multikills(&m, "me", &[5], zero)[0];
        for k in &m.kills {
            assert!((clip.start_ms..=clip.end_ms).contains(&(zero + k.at_ms)), "kill at {} s is in the clip", k.at_ms / 1000);
        }
        assert_eq!(clip.start_ms, zero + 49_910 - BEFORE_MS);
    }

    #[test]
    fn cuts_across_pieces() {
        let p = |n: u64, s: u64, e: u64| Piece { path: PathBuf::from(format!("C:\\s\\{n}.mkv")), start_ms: s, end_ms: e };
        let pieces = vec![p(1, 0, 300_000), p(2, 300_000, 600_000)];
        let mut zero = |_: &Path| 0.0;
        let one = cut_list(&pieces, 100_000, 110_000, &mut zero).unwrap();
        assert_eq!(one, "file 'C:/s/1.mkv'\ninpoint 100.000\noutpoint 110.000\n");
        let both = cut_list(&pieces, 295_000, 305_000, &mut zero).unwrap();
        assert_eq!(both, "file 'C:/s/1.mkv'\ninpoint 295.000\noutpoint 300.000\nfile 'C:/s/2.mkv'\ninpoint 0.000\noutpoint 5.000\n");
        assert!(cut_list(&pieces, 700_000, 710_000, &mut zero).is_none(), "not recorded");
        let mut later = |_: &Path| 12.5;
        assert!(cut_list(&pieces, 100_000, 110_000, &mut later).unwrap().contains("inpoint 112.500"), "a piece's own start counts");
    }
}
