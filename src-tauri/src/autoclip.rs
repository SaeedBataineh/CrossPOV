//! Auto-clips (VALORANT): while you're in a match, the recorder also writes
//! it to disk in 5-minute pieces (same encoder, no extra load). Menus, the
//! lobby and agent select aren't kept, and nothing is while VALORANT is closed.
//! When a match's data comes in, your multikills (the kill counts chosen in
//! Settings, per round) are cut out of the pieces without re-encoding,
//! named ("Ascent · Jett · Round 7 · 3K"), and the pieces are deleted.
//! The clips you saved with the hotkey during that match get the same kind
//! of name.
//!
//! Times: the match data gives each kill's time from its own clock zero;
//! each piece's start is when its recording began plus the length of the
//! pieces before it (see `pieces`). Where that zero falls on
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
pub(crate) const GUESS_LATE_MS: u64 = 115_000;
const GUESS_LATE_NO_AGENT_SELECT_MS: u64 = 30_000;
/// Room the pieces need to start: 10 minutes at the bitrate, plus this.
/// (It asked for 45 minutes before 1.1.8, so a nearly full drive skipped
/// whole matches; now it records until `LAST_BYTES` is left.)
const SPARE_BYTES: u64 = 2_000_000_000;
/// Once recording, it only stops below this (its own pieces use space, and
/// stopping mid-match would lose the rest of the match's auto-clips).
const LAST_BYTES: u64 = 2_000_000_000;
/// Pieces are deleted after this long even if no match data came (a
/// deathmatch, or a match the server never had). Match data comes within
/// minutes of a match's end, and the longest matches run about an hour.
const KEEP_PIECES: Duration = Duration::from_secs(90 * 60);
/// Recording goes on this long after a match leaves INGAME in VALORANT's log.
const AFTER_MATCH: Duration = Duration::from_secs(60);

pub fn session_dir(work: &Path) -> PathBuf {
    work.join("session")
}

/// Where the recorder should write the pieces now, if at all: auto-clip on,
/// VALORANT open and in a match, and room on the drive. `recording`: it already is (then
/// it only stops when the drive is nearly full).
pub fn wanted_session(work: &Path, settings: &Settings, game: Option<&Game>, recording: bool) -> Option<PathBuf> {
    let valorant = game.is_some_and(|g| g.exe.eq_ignore_ascii_case(VALORANT_EXE));
    if !(settings.auto_clip && (!settings.auto_clip_kills.is_empty() || settings.auto_clip_clutches) && valorant && in_match()) {
        return None;
    }
    let need = if recording { LAST_BYTES } else { needed_bytes(ffmpeg::bitrate_kbps(settings)) };
    match free_bytes(work) {
        Some(free) if free < need => {
            if !recording || free < LAST_BYTES {
                note_low_space(free, need);
            }
            gap(Gap::LowSpace);
            None
        }
        _ => Some(session_dir(work)),
    }
}

/// Whether VALORANT is in a match now (or left one under a minute ago), by
/// its log. When the log doesn't say, yes: better a few pieces too many
/// than a match with no auto-clips.
fn in_match() -> bool {
    use crate::valolog::{current_log, Loop, LoopReader};
    use std::sync::Mutex;
    use std::time::Instant;
    static FOLLOW: Mutex<Option<(LoopReader, Option<Instant>)>> = Mutex::new(None);
    let Some(log) = current_log() else { return true };
    let mut follow = FOLLOW.lock().unwrap_or_else(|e| e.into_inner());
    let (reader, last_in) = follow.get_or_insert_with(|| (LoopReader::default(), None));
    match reader.read(&log) {
        None => true,
        Some(Loop::InGame) => {
            *last_in = Some(Instant::now());
            true
        }
        Some(_) => last_in.is_some_and(|t| t.elapsed() < AFTER_MATCH),
    }
}

/// Why a match's recording has a hole: kept a few hours, to say on the
/// match why it has no auto-clips.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Gap {
    LowSpace,
}

static GAPS: std::sync::Mutex<Vec<(u64, Gap)>> = std::sync::Mutex::new(Vec::new());

/// Notes that the match isn't being recorded now, and why.
fn gap(why: Gap) {
    let now = ms(SystemTime::now());
    let mut gaps = GAPS.lock().unwrap_or_else(|e| e.into_inner());
    gaps.retain(|&(at, _)| now.saturating_sub(at) < 4 * 3_600_000);
    if gaps.last().is_none_or(|&(at, w)| w != why || now.saturating_sub(at) > 10_000) {
        gaps.push((now, why));
    }
}

/// Why nothing was recorded between `from` and `to` (wall ms), if known.
fn gap_between(from: u64, to: u64) -> Option<Gap> {
    GAPS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|&&(at, _)| at + 60_000 >= from && at <= to).map(|&(_, w)| w)
}

/// 10 minutes at `kbps` (video and sound), plus spare room.
fn needed_bytes(kbps: u32) -> u64 {
    (u64::from(kbps) + 320) * 1000 / 8 * 10 * 60 + SPARE_BYTES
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
            (Some(c), k) if k >= 2 => format!("{c} {}", kills_label(k)),
            (Some(c), _) => c.clone(),
            (None, k) => kills_label(k),
        }
    }
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The pieces, oldest first, placed on this PC's clock by what's in them.
///
/// OBS can write the pieces many minutes behind real time (seen: 15-20 min
/// at 120 fps H.265), and names and dates each file when it starts writing
/// it, not when the video in it was recorded. So only the first piece of a
/// recording ("Session <ms>.mkv", named when the recording started) is
/// placed by its name; each next one starts where the one before ends, by
/// its real length. A piece still being written (no length yet) ends where it
/// starts, so nothing is cut from it until it's done. Where each piece was
/// placed is kept in `PLACED` beside them, so the chain survives its first
/// pieces being deleted.
pub fn pieces(dir: &Path, length_of: &mut dyn FnMut(&Path) -> Option<f64>) -> Vec<Piece> {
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
    let placed_file = dir.join(PLACED);
    let known: BTreeMap<String, (u64, u64)> = fs::read(&placed_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let out = place(files, &known, length_of);
    // Keep where the finished pieces went (only those still there).
    let keep: BTreeMap<String, (u64, u64)> = out.iter().filter(|p| p.end_ms > p.start_ms).filter_map(|p| Some((name_of(&p.path)?, (p.start_ms, p.end_ms)))).collect();
    if keep != known {
        let _ = serde_json::to_vec(&keep).map(|b| fs::write(&placed_file, b));
    }
    out
}

/// Where `pieces` keeps where it placed each piece.
const PLACED: &str = "placed.json";

fn name_of(p: &Path) -> Option<String> {
    p.file_name().map(|n| n.to_string_lossy().into_owned())
}

/// "Session 1796199809102.mkv": the first piece of a recording, named when it
/// started. Its first frame can come up to a couple of seconds later (it
/// starts at the encoder's next keyframe): since 1.1.8 the recorder measures
/// that and writes the real start beside it ("Session 1796199809102.mkv.start").
fn recording_start(p: &Path) -> Option<u64> {
    let stem = p.file_stem()?.to_string_lossy().into_owned();
    let n: u64 = stem.strip_prefix("Session ")?.parse().ok()?;
    if n <= 1_000_000_000_000 {
        return None;
    }
    let real = fs::read_to_string(start_file(p)).ok().and_then(|t| t.trim().parse::<u64>().ok());
    Some(real.filter(|&r| r >= n && r < n + 10_000).unwrap_or(n))
}

/// Where the recorder writes a recording's real start (see `recording_start`).
fn start_file(piece: &Path) -> PathBuf {
    let mut s = piece.as_os_str().to_owned();
    s.push(".start");
    PathBuf::from(s)
}

/// Deletes a piece (and its start note, if any).
fn remove_piece(p: &Path) -> bool {
    let _ = fs::remove_file(start_file(p));
    fs::remove_file(p).is_ok()
}

/// `pieces` without the disk: (path, made, last written) oldest first, and
/// pieces already placed (by file name: start and end).
fn place(files: Vec<(PathBuf, u64, u64)>, known: &BTreeMap<String, (u64, u64)>, length_of: &mut dyn FnMut(&Path) -> Option<f64>) -> Vec<Piece> {
    let made: Vec<u64> = files.iter().map(|f| f.1).collect();
    let mut out: Vec<Piece> = Vec::with_capacity(files.len());
    for (i, (path, created, modified)) in files.into_iter().enumerate() {
        if let Some(&(start_ms, end_ms)) = name_of(&path).and_then(|n| known.get(&n)) {
            out.push(Piece { path, start_ms, end_ms });
            continue;
        }
        // The end of the piece before, if it's finished (same recording).
        let after = out.last().filter(|p| p.end_ms > p.start_ms).map(|p| p.end_ms);
        let start = recording_start(&path).or(after).unwrap_or(created);
        let wall = made.get(i + 1).copied().map_or(modified, |next| next.min(modified)).saturating_sub(created);
        let last = i + 1 == made.len();
        let end = match length_of(&path) {
            Some(sec) => start + (sec * 1000.0) as u64,
            None if last => start, // still being written
            None => start + wall,  // unreadable length: as long as it was written for
        };
        out.push(Piece { path, start_ms: start, end_ms: end });
    }
    out
}

/// The match's start on this PC's clock, ms since 1970. The match data's
/// time is the server's: a PC clock that's off (seen: minutes) would put
/// every cut that far off, so it's moved by how far off this PC's clock was
/// when the match was fetched (`MatchSummary::pc_clock_ahead_ms`).
pub(crate) fn started_ms(m: &MatchSummary) -> Option<u64> {
    let t = time::OffsetDateTime::parse(&m.started_at, &time::format_description::well_known::Rfc3339).ok()?;
    let server = (t.unix_timestamp_nanos() / 1_000_000) as i64;
    u64::try_from(server + m.pc_clock_ahead_ms.unwrap_or(0)).ok()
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
        for c in crate::clutch::clutches(m, me, settings.clutch_won_only).into_iter().filter(|c| settings.clips_clutch(c)) {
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
    let out = Command::new(ffmpeg).arg("-hide_banner").arg("-i").arg(file).background().output();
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
/// and deletes the pieces it no longer needs. Returns the new clips, and
/// what happened in a line to show on the match ("No auto-clips: ...").
pub fn after_match(m: &MatchSummary, settings: &Settings, work: &Path, clip_root: &Path, ffmpeg: &Path) -> (Vec<ClipInfo>, String) {
    let (made, note) = clip_match(m, settings, work, clip_root, ffmpeg);
    crate::trail(&format!("auto-clip: {} on {} ({}): {note}", m.mode, m.map, m.id));
    (made, note)
}

fn clip_match(m: &MatchSummary, settings: &Settings, work: &Path, clip_root: &Path, ffmpeg: &Path) -> (Vec<ClipInfo>, String) {
    // Deathmatch, Team Deathmatch and Skirmish are never clipped.
    if crate::matches::is_skipped(m) {
        return (Vec::new(), format!("No auto-clips: {} isn't clipped", m.mode));
    }
    let Some(me) = find_me(m, &settings.riot_id) else {
        drop_pieces(m, work, ffmpeg);
        return (Vec::new(), format!("No auto-clips: {} isn't in this match (check your Riot ID in Settings)", settings.riot_id.trim()));
    };
    let (me_id, agent) = (me.puuid.clone(), me.agent.clone());
    let existing = clips::list(clip_root);
    // Saved with the match (the same start the editor's kill marks use).
    let Some(zero) = m.clock_zero_ms.or_else(|| guess_zero(m)) else {
        return (Vec::new(), "No auto-clips: the match data has no start time".into());
    };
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
    let mut failed: Vec<String> = Vec::new();
    let mut already = 0;
    let dir = session_dir(work);
    let mut length_of = |p: &Path| ffmpeg::media_duration(ffmpeg, p);
    let wanted = if settings.auto_clip { moments(m, &me_id, settings, zero) } else { Vec::new() };
    let all = if wanted.is_empty() { pieces(&dir, &mut length_of) } else { wait_for_pieces(&dir, wanted.iter().map(|x| x.end_ms).max(), &mut length_of) };
    let end = zero + m.length_ms;
    for moment in &wanted {
        let done = existing.iter().any(|c| c.match_id.as_deref() == Some(m.id.as_str()) && c.round == Some(moment.round) && c.kills.is_some());
        if done {
            already += 1;
            continue;
        }
        match clip_moment(m, moment, &me_id, &agent, &all, settings, clip_root, ffmpeg) {
            Ok(clip) => {
                crate::trail(&format!("auto-clip: Round {} {} on {}", moment.round, moment.label(), m.map));
                made.push(clip);
            }
            Err(e) => {
                crate::trail(&format!("auto-clip: Round {} {}: {e}", moment.round, moment.label()));
                failed.push(e);
            }
        }
    }
    // Done with this match: its pieces (and older ones) go.
    for p in all.iter().filter(|p| p.end_ms > p.start_ms && p.end_ms <= end) {
        remove_piece(&p.path);
    }
    if !made.is_empty() && settings.prune_oldest {
        clips::prune(clip_root, settings.storage_limit_gb);
    }
    let note = if !settings.auto_clip {
        "Auto-clip is off in Settings".to_string()
    } else if wanted.is_empty() {
        nothing_to_clip(m, &me_id, settings)
    } else if failed.is_empty() {
        let n = made.len() + already;
        format!("{n} auto-clip{} saved", if n == 1 { "" } else { "s" })
    } else {
        let missing = failed.iter().filter(|e| e.starts_with(NOT_RECORDED)).count();
        let why = if missing == 0 {
            format!("couldn't cut {} ({})", if failed.len() == 1 { "a clip".to_string() } else { format!("{} clips", failed.len()) }, failed[0])
        } else if all.is_empty() {
            match gap_between(zero, end) {
                Some(Gap::LowSpace) => "not enough free disk space to record this match".into(),
                None => "CrossPOV didn't record this match (was VALORANT open with CrossPOV running?)".into(),
            }
        } else {
            let first = wanted.iter().find(|x| !made.iter().any(|c| c.round == Some(x.round))).map_or(0, |x| x.round);
            match gap_between(zero, end) {
                Some(Gap::LowSpace) => format!("Round {first} wasn't recorded (not enough free disk space)"),
                None => format!("Round {first} wasn't recorded"),
            }
        };
        if made.is_empty() && already == 0 { format!("No auto-clips: {why}") } else { format!("{} saved; {why}", made.len() + already) }
    };
    (made, note)
}

/// Why a match had nothing to clip, by the settings: "No auto-clips: your
/// best round was 2 kills (auto-clip is set to 4K, ACE)".
fn nothing_to_clip(m: &MatchSummary, me: &str, settings: &Settings) -> String {
    let mut per_round: BTreeMap<u32, u32> = BTreeMap::new();
    for k in m.kills.iter().filter(|k| k.killer == me && k.victim != me) {
        *per_round.entry(k.round).or_default() += 1;
    }
    let best = per_round.values().copied().max().unwrap_or(0);
    let mut kinds: Vec<u32> = settings.auto_clip_kills.clone();
    kinds.sort_unstable();
    let mut set: Vec<String> = kinds.iter().map(|&k| kills_label(k)).collect();
    if settings.auto_clip_clutches {
        set.push("clutches".into());
    }
    let set = if set.is_empty() { "nothing".to_string() } else { set.join(", ") };
    let best = match best {
        0 => "no kills".to_string(),
        1 => "1 kill in your best round".to_string(),
        n => format!("{} in your best round", kills_label(n)),
    };
    format!("No auto-clips: {best} (auto-clip is set to {set})")
}

/// Deletes the recording of a match nothing will be clipped from (a
/// deathmatch or skirmish, see `MatchEvent::Skipped`), now rather than when
/// old pieces are pruned.
pub fn drop_pieces(m: &MatchSummary, work: &Path, ffmpeg: &Path) {
    let Some(zero) = m.clock_zero_ms.or_else(|| guess_zero(m)) else { return };
    let end = zero + m.length_ms;
    let mut length_of = |p: &Path| ffmpeg::media_duration(ffmpeg, p);
    for p in pieces(&session_dir(work), &mut length_of).iter().filter(|p| p.end_ms > p.start_ms && p.end_ms <= end) {
        remove_piece(&p.path);
    }
}

/// Whether a file's video is already H.265.
fn is_hevc(ffmpeg: &Path, file: &Path) -> bool {
    Command::new(ffmpeg)
        .arg("-hide_banner")
        .arg("-i")
        .arg(file)
        .background()
        .output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stderr).lines().any(|l| l.contains("Video: hevc")))
}

/// Re-encodes an auto-clip to a smaller H.265 copy that looks the same
/// (`edit::shrink_args`), keeping its name and date; graphics-card decoding
/// first, then the CPU. Keeps the original if the copy isn't whole and
/// smaller. Returns the bytes saved. Run only with no game open: it uses the
/// graphics card's encoder.
pub fn shrink_in_place(ffmpeg: &Path, clip: &Path, enc: ffmpeg::VideoEncoder, kbps: u32) -> Result<u64, String> {
    if enc == ffmpeg::VideoEncoder::Cpu {
        return Err("no hardware encoder".into());
    }
    if is_hevc(ffmpeg, clip) {
        return Ok(0);
    }
    let meta = fs::metadata(clip).map_err(|e| e.to_string())?;
    let (before, modified) = (meta.len(), meta.modified().map_err(|e| e.to_string())?);
    let ext = clip.extension().and_then(|e| e.to_str()).unwrap_or("mp4");
    let tmp = clip.with_extension(format!("{ext}.part"));
    let run = |hw| {
        let out = Command::new(ffmpeg).args(crate::edit::shrink_args(clip, &tmp, enc, kbps, hw)).background().output().map_err(|e| e.to_string())?;
        if out.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&out.stderr).trim().lines().last().unwrap_or("FFmpeg failed").to_string()) }
    };
    let done = run(true).or_else(|_| run(false)).and_then(|()| {
        let after = fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0);
        let (was, now) = (ffmpeg::media_duration(ffmpeg, clip), ffmpeg::media_duration(ffmpeg, &tmp));
        if after == 0 || after >= before {
            return Err("not smaller".into());
        }
        if !matches!((was, now), (Some(a), Some(b)) if (a - b).abs() < 0.5) {
            return Err(format!("lengths differ ({was:?} vs {now:?})"));
        }
        fs::rename(&tmp, clip).map_err(|e| e.to_string())?;
        Ok(before - after)
    });
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    let saved = done?;
    if let Ok(f) = fs::File::options().write(true).open(clip) {
        let _ = f.set_modified(modified);
    }
    Ok(saved)
}

/// How long to wait for the recording to catch up with a match.
const WAIT_FOR_PIECES: Duration = Duration::from_secs(60 * 60);

/// The pieces, once they reach `until` (wall ms): OBS can write them well
/// behind real time. Stops waiting when the recording stopped, or after
/// `WAIT_FOR_PIECES`.
fn wait_for_pieces(dir: &Path, until: Option<u64>, length_of: &mut dyn FnMut(&Path) -> Option<f64>) -> Vec<Piece> {
    let begun = std::time::Instant::now();
    loop {
        let all = pieces(dir, length_of);
        let Some(until) = until else { return all };
        let reached = all.iter().map(|p| p.end_ms).max().unwrap_or(0);
        // Still being written: a piece written to in the last 90 s.
        let writing = fs::read_dir(dir)
            .map(|it| it.flatten().filter_map(|e| e.metadata().ok()?.modified().ok()).any(|t| t.elapsed().is_ok_and(|d| d < Duration::from_secs(90))))
            .unwrap_or(false);
        if reached >= until || !writing || begun.elapsed() > WAIT_FOR_PIECES {
            return all;
        }
        if begun.elapsed() < Duration::from_secs(1) {
            crate::trail(&format!("auto-clip: waiting for the recording to catch up ({} s behind)", until.saturating_sub(reached) / 1000));
        }
        std::thread::sleep(Duration::from_secs(30));
    }
}

/// How `clip_moment`'s error starts when the pieces don't cover the moment.
const NOT_RECORDED: &str = "not recorded";

fn clip_moment(m: &MatchSummary, moment: &Moment, me: &str, agent: &str, pieces: &[Piece], settings: &Settings, clip_root: &Path, ffmpeg: &Path) -> Result<ClipInfo, String> {
    let mut zero = |p: &Path| start_of(ffmpeg, p);
    let list = cut_list(pieces, moment.start_ms, moment.end_ms, &mut zero).ok_or(format!("{NOT_RECORDED} (CrossPOV wasn't recording then)"))?;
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
        .and_then(|t| t.format(time::macros::format_description!("[year]-[month]-[day]")).ok())
        .unwrap_or_default();
    let ext = if settings.format == Container::Mkv { "mkv" } else { "mp4" };
    let out = clip_file(clip_root, &dir, &format!("Clip {when} R{} {}", moment.round, moment.label()), ext);
    let list_file = dir.join(format!(".autoclip-{}.txt", std::process::id()));
    fs::write(&list_file, list).map_err(|e| e.to_string())?;
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i"].iter().map(|s| s.to_string()).collect();
    args.push(list_file.to_string_lossy().into_owned());
    args.extend(["-map", "0", "-c", "copy", "-avoid_negative_ts", "make_zero"].iter().map(|s| s.to_string()));
    args.extend(crate::tracks::names_args(&crate::tracks::current_or(settings)));
    if ext == "mp4" {
        args.extend(["-movflags", "+faststart"].iter().map(|s| s.to_string()));
    }
    args.push(out.to_string_lossy().into_owned());
    let res = Command::new(ffmpeg).args(&args).background().output();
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
    let _ = Command::new(ffmpeg).args(ffmpeg::thumbnail_args(&out, &thumb)).background().output();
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

/// "Clip 2026-12-17 R7 3K.mp4" in `dir`, or "Clip 2026-12-17 R7 3K (2).mp4"
/// when that name (or its thumbnail and details, which go by name) is taken,
/// e.g. by round 7 of an earlier match that day.
fn clip_file(clip_root: &Path, dir: &Path, name: &str, ext: &str) -> PathBuf {
    let taken = |p: &Path| p.exists() || clips::meta_path(clip_root, p).exists() || clips::thumb_path(clip_root, p).exists();
    let mut out = dir.join(format!("{name}.{ext}"));
    let mut n = 2;
    while taken(&out) {
        out = dir.join(format!("{name} ({n}).{ext}"));
        n += 1;
    }
    out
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
            meta.marks_synced = None; // New marks: checked against the video again.
        }
        clips::write_meta(clip_root, path, &meta);
    }
}

/// Deletes pieces nothing will need (see `KEEP_PIECES`). Returns the bytes freed.
pub fn prune(work: &Path) -> u64 {
    let now = ms(SystemTime::now());
    let mut freed = 0;
    let files = fs::read_dir(session_dir(work)).map(|it| it.flatten().collect::<Vec<_>>()).unwrap_or_default();
    for e in files.iter().filter(|e| e.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("mkv"))) {
        let Ok(meta) = e.metadata() else { continue };
        if now.saturating_sub(meta.modified().map(ms).unwrap_or(now)) > KEEP_PIECES.as_millis() as u64 && remove_piece(&e.path()) {
            freed += meta.len();
        }
    }
    // Start notes whose piece is gone.
    for e in files.iter().filter(|e| e.path().extension().is_some_and(|x| x == "start")) {
        if !e.path().with_extension("").is_file() {
            let _ = fs::remove_file(e.path());
        }
    }
    freed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::matches::{MatchKill, MatchPlayer, MatchRound};

    #[test]
    fn clip_names_use_spaces_and_never_reuse_a_name() {
        let root = std::env::temp_dir().join(format!("crosspov-names-{}", std::process::id()));
        let dir = root.join(MY_CLIPS);
        fs::create_dir_all(&dir).unwrap();
        let first = clip_file(&root, &dir, "Clip 2026-12-17 R7 3K", "mp4");
        assert_eq!(first.file_name().unwrap(), "Clip 2026-12-17 R7 3K.mp4");
        fs::write(&first, b"x").unwrap();
        let second = clip_file(&root, &dir, "Clip 2026-12-17 R7 3K", "mp4");
        assert_eq!(second.file_name().unwrap(), "Clip 2026-12-17 R7 3K (2).mp4");
        let _ = fs::remove_dir_all(&root);
    }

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
    fn a_pc_clock_thats_off_moves_the_match_start() {
        let m = game();
        let fast = MatchSummary { pc_clock_ahead_ms: Some(150_000), ..game() };
        assert_eq!(started_ms(&fast).unwrap() - started_ms(&m).unwrap(), 150_000, "a PC 2.5 min fast sees the match 2.5 min later");
        assert_eq!(guess_zero(&fast).unwrap() - guess_zero(&m).unwrap(), 150_000);
    }

    #[test]
    fn says_why_a_match_had_nothing_to_clip() {
        let settings = Settings { auto_clip_kills: vec![5, 4], auto_clip_clutches: false, ..Settings::default() };
        assert_eq!(nothing_to_clip(&game(), "me", &settings), "No auto-clips: 3K in your best round (auto-clip is set to 4K, ACE)");
        assert_eq!(nothing_to_clip(&game(), "nobody", &settings), "No auto-clips: no kills (auto-clip is set to 4K, ACE)");
    }

    #[test]
    fn a_recording_starts_where_the_recorder_measured_it() {
        let dir = std::env::temp_dir().join(format!("crosspov-start-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let piece = dir.join("Session 1796199809102.mkv");
        assert_eq!(recording_start(&piece), Some(1_796_199_809_102), "named start without a note");
        fs::write(start_file(&piece), "1796199810402").unwrap();
        assert_eq!(recording_start(&piece), Some(1_796_199_810_402), "1.3 s later, at its first keyframe");
        fs::write(start_file(&piece), "1796199909102").unwrap();
        assert_eq!(recording_start(&piece), Some(1_796_199_809_102), "a note far off is ignored");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn room_needed_follows_the_bitrate() {
        let gb = |b: u64| b as f64 / 1e9;
        assert!((gb(needed_bytes(25_000)) - 3.9).abs() < 0.1, "25 Mbps: {}", gb(needed_bytes(25_000)));
        assert!((gb(needed_bytes(50_000)) - 5.8).abs() < 0.1, "50 Mbps: {}", gb(needed_bytes(50_000)));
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
        // Round 2: a1 falls (1v3), then your 3K. Round 3: a1 falls (1v3), one kill, round
        // won some other way: not a clutch of yours.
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
        assert_eq!(got.len(), 1);
        assert_eq!((got[0].round, got[0].label(), got[0].start_ms, got[0].end_ms), (2, "1v3 3K".to_string(), zero + 105_000, zero + 136_000));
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
    fn pieces_are_placed_by_their_length_not_their_file_dates() {
        // Seen 2026-12-02: the recording began 11:23:29 but OBS wrote 5-minute
        // pieces at half speed, so each file was made ~5 min later than the last.
        let t0 = 1_796_199_809_102;
        let f = |name: &str, made: u64| (PathBuf::from(format!("C:\\s\\{name}.mkv")), made, made + 600_000);
        let files = vec![
            f("Session 1796199809102", t0),
            f("Session 2026-12-02 11-30-13", t0 + 404_000),
            f("Session 2026-12-02 11-40-47", t0 + 1_038_000),
            f("Session 2026-12-02 11-51-27", t0 + 1_678_000),
        ];
        let mut len = |p: &Path| (!p.to_string_lossy().contains("11-51-27")).then_some(300.0);
        let got = place(files.clone(), &BTreeMap::new(), &mut len);
        let spans: Vec<(u64, u64)> = got.iter().map(|p| (p.start_ms - t0, p.end_ms - t0)).collect();
        assert_eq!(spans, [(0, 300_000), (300_000, 600_000), (600_000, 900_000), (900_000, 900_000)], "the last is still being written");
        // The Round 1 clip (303-341 s into the recording) comes from the second piece.
        let mut zero = |_: &Path| 0.0;
        let list = cut_list(&got, t0 + 303_426, t0 + 341_483, &mut zero).unwrap();
        assert!(list.starts_with("file 'C:/s/Session 2026-12-02 11-30-13.mkv'\ninpoint 3.426\noutpoint 41.483"), "{list}");
        // Once its first pieces are deleted, the rest stay where they were.
        let known: BTreeMap<String, (u64, u64)> = got.iter().take(3).map(|p| (name_of(&p.path).unwrap(), (p.start_ms, p.end_ms))).collect();
        let later = place(files[2..].to_vec(), &known, &mut |_: &Path| Some(301.62));
        assert_eq!((later[1].start_ms - t0, later[1].end_ms - t0), (900_000, 1_201_620));
        // An old recording without its first piece: file dates, as before.
        let lone = place(vec![f("Session 2026-12-02 11-30-13", t0)], &BTreeMap::new(), &mut |_: &Path| Some(300.0));
        assert_eq!((lone[0].start_ms, lone[0].end_ms), (t0, t0 + 300_000));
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
