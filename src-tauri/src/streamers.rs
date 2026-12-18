//! Streamer clips: after a match, ask the server which players were live on
//! Twitch, work out the moments you fought each of them (from the kill
//! timestamps), and download just those seconds of their VOD with yt-dlp.
//!
//! VOD time of a moment = (match start - VOD start) + time into the match.
//! The server gives the first part as `offset_sec`.

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime},
};

use serde::{Deserialize, Serialize};

use crate::{
    fastvod,
    clips::{self, ClipInfo, ClipMeta, STREAMER_CLIPS},
    ffmpeg::{self, NoWindow},
    matches::{find_me, MatchStore, MatchSummary},
    procs,
    settings::{DownloadQuality, Settings},
};

// ---------- server response ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: String,
    pub login: String,
    pub display_name: String,
    /// Their Twitch profile picture (on Twitch's image server), when the server sent one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vod {
    pub id: String,
    pub url: String,
    pub started_at: String,
    pub duration_sec: f64,
    pub offset_sec: f64,
    pub live: bool,
}

/// Twitch's VOD of a live stream trails the broadcast by about this much.
const LIVE_VOD_LAG_S: f64 = 90.0;

impl Vod {
    /// How much of the VOD can be downloaded now. A live stream's VOD grows
    /// in real time, so this doesn't wait for the server to report it.
    pub fn available_sec(&self, now_ms: u64) -> f64 {
        if !self.live {
            return self.duration_sec;
        }
        let started = time::OffsetDateTime::parse(&self.started_at, &time::format_description::well_known::Rfc3339)
            .map(|t| (t.unix_timestamp_nanos() / 1_000_000) as f64)
            .unwrap_or(0.0);
        if started <= 0.0 {
            return self.duration_sec;
        }
        self.duration_sec.max((now_ms as f64 - started) / 1000.0 - LIVE_VOD_LAG_S)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamerHit {
    pub puuid: String,
    pub name: String,
    pub tag: String,
    pub channel: Channel,
    pub vod: Option<Vod>,
    pub live_game: Option<String>,
    /// How far their VOD is shifted from the match clock, measured by the scanner.
    #[serde(default)]
    pub verify: Option<VerifyInfo>,
}

#[derive(Deserialize)]
struct StreamersResponse {
    streamers: Vec<StreamerHit>,
    /// Streams the scoreboard scanner found in this match (any name).
    #[serde(default)]
    suggested: Vec<Suggested>,
    /// "pending" while the scanner is still checking.
    #[serde(default)]
    scanner: Option<String>,
    /// For one channel the user linked: did its VOD show this match? (/channel only)
    #[serde(default)]
    verify: Option<VerifyInfo>,
}

/// The scoreboard scanner's verdict on a channel linked by hand.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyInfo {
    /// "match", "otherTeam", "different", "pending", "unknown" or "off".
    pub verdict: String,
    #[serde(default)]
    pub delay_sec: Option<f64>,
}

impl VerifyInfo {
    /// Why this link can't be right, or None.
    pub fn rejection(&self, login: &str) -> Option<String> {
        match self.verdict.as_str() {
            "different" => Some(format!(
                "{login} was live, but their stream showed a different game at that time (their scoreboard didn't match this match), so no clips were made. Check the channel name."
            )),
            "otherTeam" => Some(format!("{login} was in this match, but on the other team. Pick the player they were on the other team.")),
            _ => None,
        }
    }
    pub fn pending(&self) -> bool {
        self.verdict == "pending"
    }
}

/// A stream the scoreboard scanner saw in this match. Which player it is
/// isn't known, so the user picks from the team (once).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggested {
    pub login: String,
    #[serde(default)]
    pub display_name: Option<String>,
    /// Team id of the streamer in this match.
    pub team: String,
    /// Their measured broadcast delay, used to place clips.
    #[serde(default)]
    pub delay_sec: Option<f64>,
    /// Live during the match but they don't save VODs: nothing to clip, so nothing to pick.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_vod: bool,
}

/// What the server knows about a match's streamers.
pub struct StreamerCheck {
    pub hits: Vec<StreamerHit>,
    pub suggested: Vec<Suggested>,
    pub scanner_pending: bool,
}

#[derive(Deserialize)]
struct ErrorResponse {
    error: String,
}

#[cfg(test)]
pub fn test_agent() -> ureq::Agent {
    agent()
}

fn agent() -> ureq::Agent {
    // Windows' own TLS and certificate store, like a browser; if the PC's DNS
    // fails, addresses are looked up over HTTPS instead (net.rs).
    crate::net::agent(
        ureq::Agent::config_builder()
            .tls_config(crate::net::tls())
            .timeout_global(Some(Duration::from_secs(30)))
            .http_status_as_error(false)
            // The server uses this to turn away out-of-date versions.
            .user_agent(crate::USER_AGENT)
            .build(),
    )
}

/// Asks the server which players in a match were streaming.
pub fn fetch_streamers(server: &str, m: &MatchSummary, me: Option<&str>) -> Result<StreamerCheck, String> {
    let url = format!("{}/api/match/{}/{}/streamers", server.trim_end_matches('/'), m.region, m.id);
    let mut req = agent().get(&url);
    if let Some(me) = me {
        req = req.query("me", me);
    }
    let mut res = req.call().map_err(|e| crate::net_error(&e.to_string()))?;
    let status = res.status().as_u16();
    if status == 200 {
        let body: StreamersResponse = res.body_mut().read_json().map_err(|e| format!("Unexpected answer from the server: {e}"))?;
        Ok(StreamerCheck { hits: body.streamers, suggested: body.suggested, scanner_pending: body.scanner.as_deref() == Some("pending") })
    } else {
        Err(res.body_mut().read_json::<ErrorResponse>().map(|e| e.error).unwrap_or_else(|_| format!("Server error ({status})")))
    }
}

// ---------- moments ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Moment {
    KilledYou,
    YouKilled,
    /// You and the streamer killed each other within seconds (one clip).
    Trade,
    Round,
    /// A teammate's POV of your clutch round.
    Clutch,
}

impl Moment {
    pub fn label(self) -> &'static str {
        match self {
            Moment::KilledYou => "They killed you",
            Moment::YouKilled => "You killed them",
            Moment::Trade => "Traded kills",
            Moment::Round => "Round you both played",
            Moment::Clutch => "Your clutch",
        }
    }
    fn slug(self) -> &'static str {
        match self {
            Moment::KilledYou => "killed-you",
            Moment::YouKilled => "you-killed",
            Moment::Trade => "trade",
            Moment::Round => "round",
            Moment::Clutch => "clutch",
        }
    }
}

/// A piece of the match to clip, in seconds from the match start.
#[derive(Debug, Clone, PartialEq)]
pub struct Window {
    pub start: f64,
    pub end: f64,
    pub round: u32,
    pub moment: Moment,
    /// Clutches: "1v3", for the clip's name.
    pub clutch: Option<String>,
}

impl Window {
    /// Stable id so a window is only downloaded once.
    pub fn key(&self) -> String {
        format!("{}-{}-{}", self.round, self.moment.slug(), (self.start * 10.0).round() as i64)
    }

    /// What the clip shows: "They killed you", "Your 1v3 clutch".
    pub fn label(&self) -> String {
        match &self.clutch {
            Some(c) => format!("Your {c} clutch"),
            None => self.moment.label().into(),
        }
    }
}

/// Everything to clip from `them`'s VOD: your fights with them, and if
/// they're a teammate, your clutches (per the user's settings).
pub fn windows(m: &MatchSummary, me: &str, them: &str, s: &Settings) -> Vec<Window> {
    let mut out = fight_windows(m, me, them, s);
    if s.clip_team_clutches && crate::clutch::teammates(m, me, them) {
        out.extend(clutch_windows(m, me, s));
    }
    out
}

/// Your clutches, in seconds from the match start.
pub fn clutch_windows(m: &MatchSummary, me: &str, s: &Settings) -> Vec<Window> {
    crate::clutch::clutches(m, me, s.clutch_won_only)
        .into_iter()
        .filter(|c| s.clips_clutch(c))
        .map(|c| Window { start: c.start_ms as f64 / 1000.0, end: c.end_ms as f64 / 1000.0, round: c.round, moment: Moment::Clutch, clutch: Some(c.label()) })
        .collect()
}

/// The moments between `me` and `them` worth clipping, per the user's settings.
/// Overlapping windows are merged.
pub fn fight_windows(m: &MatchSummary, me: &str, them: &str, s: &Settings) -> Vec<Window> {
    let (before, after) = (f64::from(s.seconds_before), f64::from(s.seconds_after));
    let mut out: Vec<Window> = Vec::new();
    if s.clip_whole_round {
        let mut rounds: Vec<u32> = m
            .kills
            .iter()
            .filter(|k| {
                (s.clip_you_killed && k.killer == me && k.victim == them)
                    || (s.clip_killed_you && k.killer == them && k.victim == me)
            })
            .map(|k| k.round)
            .collect();
        rounds.dedup();
        for r in rounds {
            let start = m.rounds.iter().find(|x| x.index == r).and_then(|x| x.start_ms);
            let next = m.rounds.iter().find(|x| x.index == r + 1).and_then(|x| x.start_ms);
            let last_kill = m.kills.iter().filter(|k| k.round == r).map(|k| k.at_ms).max();
            if let (Some(a), Some(b)) = (start, next.or(last_kill.map(|t| t + 5_000))) {
                out.push(Window { start: a as f64 / 1000.0, end: b as f64 / 1000.0, round: r, moment: Moment::Round, clutch: None });
            }
        }
        return out;
    }
    // One clip per fight: `before` seconds, the fight, `after` seconds. Only
    // the same exchange (a trade within TRADE_GAP, same round) shares a clip;
    // fights further apart get their own clips even if those overlap, so every
    // clip has the fight where the settings put it.
    let mut last_kill_at: Option<f64> = None;
    for k in &m.kills {
        let moment = if k.killer == them && k.victim == me && s.clip_killed_you {
            Moment::KilledYou
        } else if k.killer == me && k.victim == them && s.clip_you_killed {
            Moment::YouKilled
        } else {
            continue;
        };
        let t = k.at_ms as f64 / 1000.0;
        match (out.last_mut(), last_kill_at) {
            (Some(prev), Some(last)) if prev.round == k.round && t - last <= TRADE_GAP => {
                prev.end = t + after;
                if prev.moment != moment {
                    prev.moment = Moment::Trade;
                }
            }
            _ => out.push(Window { start: (t - before).max(0.0), end: t + after, round: k.round, moment, clutch: None }),
        }
        last_kill_at = Some(t);
    }
    out
}

/// Kills between you and the streamer this close together are one exchange.
const TRADE_GAP: f64 = 10.0;

// ---------- yt-dlp ----------

#[cfg(windows)]
const YTDLP_EXE: &str = "yt-dlp.exe";
#[cfg(not(windows))]
const YTDLP_EXE: &str = "yt-dlp";

/// `CROSSPOV_YTDLP`, then next to the app, then PATH.
pub fn locate_ytdlp() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("CROSSPOV_YTDLP").map(PathBuf::from) {
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = crate::tools::get(YTDLP_EXE) {
        return Some(p);
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        let p = dir.join(YTDLP_EXE);
        if p.is_file() {
            return Some(p);
        }
    }
    ffmpeg::which(YTDLP_EXE)
}

/// yt-dlp format choice for a download quality.
pub fn ytdlp_format(quality: DownloadQuality) -> &'static str {
    match quality {
        DownloadQuality::Source => "best",
        DownloadQuality::P1080 => "best[height<=1080]/best",
        DownloadQuality::P720 => "best[height<=720]/best",
    }
}

pub fn ytdlp_args(vod_url: &str, from: f64, to: f64, quality: DownloadQuality, ffmpeg: &Path, out_stem: &Path) -> Vec<String> {
    let format = ytdlp_format(quality);
    vec![
        "--no-warnings".into(),
        "--quiet".into(),
        "--no-progress".into(),
        "--no-part".into(),
        "--no-playlist".into(),
        "--ffmpeg-location".into(),
        ffmpeg.to_string_lossy().into_owned(),
        "-f".into(),
        format.into(),
        "--download-sections".into(),
        format!("*{from:.1}-{to:.1}"),
        "--remux-video".into(),
        "mp4".into(),
        "-o".into(),
        format!("{}.%(ext)s", out_stem.to_string_lossy()),
        // "--": whatever comes next is a URL, never an option.
        "--".into(),
        vod_url.into(),
    ]
}

/// Only plain Twitch VOD links are downloaded, whatever the server says.
pub fn is_twitch_vod_url(url: &str) -> bool {
    url.strip_prefix("https://www.twitch.tv/videos/")
        .is_some_and(|id| !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()))
}

/// A match recording the CrossPOV server made of a streamer who saves no
/// VODs: `<server>/api/rec/<32 hex>/index.m3u8`, on the server the app uses.
pub fn is_recording_url(url: &str, server_url: &str) -> bool {
    let base = format!("{}/api/rec/", server_url.trim_end_matches('/'));
    base.starts_with("https://")
        && url
            .strip_prefix(&base)
            .and_then(|rest| rest.strip_suffix("/index.m3u8"))
            .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// A channel name or match id made safe for a file name: letters, digits and _ only.
pub fn file_safe(s: &str, max: usize) -> String {
    let out: String = s.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(max).collect();
    if out.is_empty() { "unknown".into() } else { out }
}

#[derive(Debug, PartialEq)]
pub enum DownloadError {
    SubOnly,
    Gone,
    Other(String),
}

/// Reads yt-dlp's error text.
pub fn classify_error(stderr: &str) -> DownloadError {
    let s = stderr.to_lowercase();
    if s.contains("subscriber") || s.contains("sub-only") || s.contains("subs only") {
        DownloadError::SubOnly
    } else if s.contains("does not exist") || s.contains("404") || s.contains("not available") || s.contains("was deleted") {
        DownloadError::Gone
    } else {
        DownloadError::Other(stderr.trim().lines().last().unwrap_or("download failed").chars().take(300).collect())
    }
}

fn download(ytdlp: &Path, _ffmpeg: &Path, args: Vec<String>) -> Result<(), DownloadError> {
    let out = Command::new(ytdlp)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .background()
        .output()
        .map_err(|e| DownloadError::Other(format!("couldn't run yt-dlp: {e}")))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(classify_error(&String::from_utf8_lossy(&out.stderr)))
    }
}

// ---------- state ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StreamerStatus {
    /// Found; clips are being downloaded or waiting for the VOD to catch up.
    Working,
    /// All fights saved.
    Clipped,
    /// Streamer found, but you never fought them.
    NoFights,
    /// They were live, but don't save VODs.
    NoVod,
    /// VOD is for subscribers only; skipped.
    SubOnly,
    /// VOD deleted or downloads keep failing.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    pub puuid: String,
    pub name: String,
    pub channel: Channel,
    pub vod: Option<Vod>,
    pub status: StreamerStatus,
    pub clips: u32,
    pub fights: u32,
    #[serde(default)]
    pub done: Vec<String>,
    #[serde(default)]
    pub failures: u32,
    pub message: Option<String>,
    /// Added by the user with "Played against a streamer it missed?".
    #[serde(default)]
    pub manual: bool,
    /// Their broadcast delay in seconds (from the scoreboard scanner), added to VOD times.
    #[serde(default)]
    pub delay_sec: f64,
    /// A linked channel whose VOD is still being checked against this match:
    /// nothing is downloaded until the check says it's the right game.
    #[serde(default)]
    pub checking: bool,
    /// Rough seconds until all their clips are saved (shown as "about 2 min left").
    #[serde(default)]
    pub eta_sec: Option<u64>,
    /// How late this match is in their VOD, read from the VOD itself (their
    /// kills in their kill feed, `vodsync`). Wins over `delay_sec`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vod_shift_sec: Option<f64>,
    /// Whether reading `vod_shift_sec` was tried (it's tried once).
    #[serde(default)]
    pub vod_synced: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchStreamers {
    pub match_id: String,
    pub checked_ms: Option<u64>,
    pub error: Option<String>,
    pub players: Vec<PlayerState>,
    /// Nothing left to do for this match.
    pub finished: bool,
    /// How many times the server has been asked about this match.
    #[serde(default)]
    pub checks: u32,
    /// Streams the scoreboard scanner found, waiting for the user to say which player they were.
    #[serde(default)]
    pub suggested: Vec<Suggested>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[derive(Clone)]
pub struct StreamerStore {
    dir: PathBuf,
}

impl StreamerStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }
    fn path(&self, id: &str) -> PathBuf {
        let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        self.dir.join(format!("{safe}.streamers.json"))
    }
    pub fn get(&self, id: &str) -> MatchStreamers {
        fs::read(self.path(id))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(|| MatchStreamers { match_id: id.to_string(), ..Default::default() })
    }
    pub fn put(&self, s: &MatchStreamers) {
        let _ = fs::create_dir_all(&self.dir);
        if let Ok(json) = serde_json::to_vec(s) {
            let _ = fs::write(self.path(&s.match_id), json);
        }
    }
}

/// A channel the user linked to a player by hand ("Missed a streamer?").
/// This is the app's own copy. Once the scanner sees this match in the channel's VOD,
/// the server saves the link too (source "submitted") and uses it for everyone.
/// The app no longer lists these; it keeps re-checking them in later matches.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    /// Riot's permanent player id; stays the same when they rename the account.
    pub puuid: String,
    pub login: String,
    /// What the player was when linked, e.g. "Enemy · Raze", so the user can tell links apart.
    pub label: String,
    pub added_ms: u64,
    /// Later matches where this link found the streamer live.
    pub seen: u32,
    /// Their broadcast delay in seconds, if the scoreboard scanner measured it.
    #[serde(default)]
    pub delay_sec: f64,
}

#[derive(Clone)]
pub struct LinkStore {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl LinkStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path, lock: Arc::new(Mutex::new(())) }
    }
    pub fn all(&self) -> Vec<Link> {
        fs::read(&self.path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    fn write(&self, links: &[Link]) {
        if let Some(dir) = self.path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_vec_pretty(links) {
            let tmp = self.path.with_extension("json.tmp");
            if fs::write(&tmp, json).is_ok() {
                let _ = fs::rename(&tmp, &self.path);
            }
        }
    }
    /// Adds or updates the link for a player.
    pub fn save(&self, puuid: &str, login: &str, label: &str, delay_sec: f64) {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut links = self.all();
        // One link per player and one player per channel: relinking a channel
        // to someone else (e.g. the wrong player was picked) replaces it.
        links.retain(|l| l.puuid != puuid && l.login != login);
        links.push(Link { puuid: puuid.into(), login: login.into(), label: label.into(), added_ms: now_ms(), seen: 0, delay_sec });
        self.write(&links);
    }
    /// A new delay for a linked channel (the user lined its clips up by hand).
    pub fn set_delay(&self, login: &str, delay_sec: f64) {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut links = self.all();
        if let Some(l) = links.iter_mut().find(|l| l.login.eq_ignore_ascii_case(login)) {
            l.delay_sec = delay_sec;
            self.write(&links);
        }
    }
    pub fn remove(&self, puuid: &str) {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut links = self.all();
        links.retain(|l| l.puuid != puuid);
        self.write(&links);
    }
    fn mark_seen(&self, puuid: &str) {
        let _g = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut links = self.all();
        if let Some(l) = links.iter_mut().find(|l| l.puuid == puuid) {
            l.seen += 1;
        }
        self.write(&links);
    }
}

/// A Twitch login from what the user typed ("twitch.tv/Name", a full URL, or just the name).
pub fn clean_login(input: &str) -> Option<String> {
    let l = input.trim().trim_start_matches("https://").trim_start_matches("http://").trim_start_matches("www.").trim_start_matches("twitch.tv/");
    let l = l.split(['/', '?', '#']).next().unwrap_or("").to_lowercase();
    (3..=25).contains(&l.len()).then_some(l).filter(|l| l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
}

/// Asks the server whether `login` was live during this match as player `puuid`,
/// and whether their VOD's scoreboard shows this match.
pub fn fetch_channel(server: &str, m: &MatchSummary, puuid: &str, login: &str) -> Result<(Option<StreamerHit>, VerifyInfo), String> {
    let url = format!("{}/api/match/{}/{}/channel", server.trim_end_matches('/'), m.region, m.id);
    let mut res = agent()
        .get(&url)
        .query("login", login)
        .query("puuid", puuid)
        .call()
        .map_err(|e| crate::net_error(&e.to_string()))?;
    let status = res.status().as_u16();
    if status != 200 {
        return Err(res.body_mut().read_json::<ErrorResponse>().map(|e| e.error).unwrap_or_else(|_| format!("Server error ({status})")));
    }
    let hits: StreamersResponse = res.body_mut().read_json().map_err(|e| e.to_string())?;
    let verify = hits.verify.unwrap_or_else(|| VerifyInfo { verdict: "unknown".into(), delay_sec: None });
    Ok((hits.streamers.into_iter().next(), verify))
}

/// Applies a verdict to a linked player: start downloading, keep waiting, or stop.
fn apply_verify(p: &mut PlayerState, v: &VerifyInfo) {
    if let Some(why) = v.rejection(&p.channel.login) {
        p.checking = false;
        p.status = StreamerStatus::Failed;
        p.message = Some(why);
        return;
    }
    p.checking = v.pending();
    if p.checking {
        p.message = Some("Checking their VOD shows this match…".into());
    } else if p.message.as_deref() == Some("Checking their VOD shows this match…") {
        p.message = None;
    }
    if let Some(d) = v.delay_sec.filter(|_| matches!(v.verdict.as_str(), "match" | "unknown")) {
        p.delay_sec = d.clamp(0.0, 300.0);
    }
}

/// "Enemy · Raze": how a player is shown, without their Riot name.
pub fn player_label(player: &crate::matches::MatchPlayer, me: Option<&crate::matches::MatchPlayer>) -> String {
    let side = match me {
        Some(me) if me.team == player.team => "Teammate",
        Some(_) => "Enemy",
        None => "Player",
    };
    format!("{side} · {}", player.agent)
}

/// Shown when the match was played on a Riot ID other than the one in Settings.
pub const NOT_YOUR_MATCH: &str = "Your Riot ID in Settings isn't one of the players in this match.";

/// Settles streamers that can't make progress, so none shows "downloading 0/0"
/// for ever: no fights with you means nothing to clip, and a match that ran out
/// of time keeps what it got.
pub fn settle_stuck(state: &mut MatchStreamers, me_known: bool) {
    for p in state.players.iter_mut().filter(|p| p.status == StreamerStatus::Working && !p.checking) {
        if !me_known {
            // Your Riot ID isn't one of this match's players (another account,
            // or it changed): there's no way to find your fights, so don't wait.
            p.status = StreamerStatus::Failed;
            p.message = Some(NOT_YOUR_MATCH.into());
        } else if p.fights == 0 {
            p.status = StreamerStatus::NoFights;
        } else if state.finished {
            if p.clips > 0 {
                p.status = StreamerStatus::Clipped;
            } else {
                p.status = StreamerStatus::Failed;
                p.message = Some("Their VOD wasn't ready in time.".into());
            }
        }
        if p.status != StreamerStatus::Working {
            p.eta_sec = None;
        }
    }
}

/// Drops streamers the server found only by name and no longer reports, e.g.
/// a same-name channel it now knows was playing another game. Kept: channels
/// linked by hand (`manual`, or a player in `linked`), and anyone with clips
/// already saved.
pub fn drop_unreported(state: &mut MatchStreamers, hits: &[StreamerHit], linked: &[String]) {
    state.players.retain(|p| {
        let keep = p.manual
            || p.clips > 0
            || !p.done.is_empty()
            || linked.contains(&p.puuid)
            || hits.iter().any(|h| h.puuid == p.puuid);
        if !keep {
            crate::trail(&format!("streamer clips: {} no longer reported for {}, removed", p.channel.login, state.match_id));
        }
        keep
    });
}

/// Merges a fresh server answer into what we already know for a match.
pub fn merge_hits(state: &mut MatchStreamers, hits: Vec<StreamerHit>, m: &MatchSummary, me: Option<&str>, s: &Settings) {
    for hit in hits {
        let fights = me.map(|me| windows(m, me, &hit.puuid, s).len() as u32).unwrap_or(0);
        // Nothing between you two to clip (a teammate with no clutch of yours,
        // or an enemy you never fought): settle now instead of lining up their VOD for nothing.
        let nothing = me.is_some() && fights == 0;
        let shift = if nothing { None } else { hit.verify.clone() };
        if let Some(p) = state.players.iter_mut().find(|p| p.puuid == hit.puuid) {
            if hit.channel.avatar.is_some() {
                p.channel.avatar = hit.channel.avatar.clone(); // A later check can bring their picture.
            }
            p.vod = hit.vod.or(p.vod.take());
            p.fights = fights;
            if nothing && p.status == StreamerStatus::Working {
                p.status = StreamerStatus::NoFights;
                p.checking = false;
                p.eta_sec = None;
            }
            if let Some(v) = &shift {
                apply_shift(p, v);
            }
        } else {
            state.players.push(PlayerState {
                puuid: hit.puuid,
                name: hit.name,
                channel: hit.channel,
                status: if hit.vod.is_none() { StreamerStatus::NoVod } else if nothing { StreamerStatus::NoFights } else { StreamerStatus::Working },
                vod: hit.vod,
                clips: 0,
                fights,
                done: Vec::new(),
                failures: 0,
                message: None,
                manual: false,
                delay_sec: 0.0,
                checking: false,
                eta_sec: None,
                vod_shift_sec: None,
                vod_synced: false,
            });
            if let (Some(v), Some(p)) = (&shift, state.players.last_mut()) {
                apply_shift(p, v);
            }
        }
    }
}

/// A streamer found by name: wait for the scanner's measured shift, then use it.
/// (Their verdict is never used to reject them: their name already matched.)
fn apply_shift(p: &mut PlayerState, v: &VerifyInfo) {
    if p.manual {
        return; // linked by hand: apply_verify handles these
    }
    p.checking = v.pending();
    if let Some(d) = v.delay_sec {
        p.delay_sec = d.clamp(0.0, 300.0);
    }
}

/// Seconds until every fight is saved: the ones the VOD already covers at
/// `per_clip` each, plus the wait for a live stream's VOD to reach the rest.
pub fn eta(windows: &[Window], done: &[String], shift: f64, available: f64, per_clip: f64) -> Option<u64> {
    let left: Vec<&Window> = windows.iter().filter(|w| !done.contains(&w.key())).collect();
    if left.is_empty() {
        return None;
    }
    let wait = left.iter().map(|w| shift + w.end - available).fold(0.0_f64, f64::max);
    Some((wait + left.len() as f64 * per_clip).ceil().max(1.0) as u64)
}

/// A VOD's shift once the user moved its clips `nudge` seconds later.
pub fn corrected_shift(used: f64, nudge: f64) -> f64 {
    (used - nudge).clamp(0.1, 300.0)
}

/// Streamers downloaded at the same time.
const PARALLEL_STREAMERS: usize = 3;

/// A streamer's usual broadcast delay, for a VOD whose shift couldn't be
/// measured. Measured 2026-12-18 (cloudey, Corrode): 126.6 s shift with the
/// match clock ~115 s after the match data's start, so ~11 s.
const GUESS_STREAM_DELAY_S: f64 = 10.0;
/// Extra seconds on each side of a clip whose shift is a guess, so the moment
/// is in it even when the guess is off by that much.
pub const GUESS_PAD_S: f64 = 15.0;

/// Used when a VOD's shift couldn't be measured (scanner down, scoreboard
/// hidden, not read yet): how late the match's moments are in VODs. The
/// match clock starts after agent select and loading (this PC's VALORANT log
/// says how long when it had the match, else the usual ~115 s), plus the
/// streamer's own delay. It used to be a flat 75 s (measured in Nov 2026),
/// which put a clip of a 2v4 in round 1 ~50 s early, in the buy phase.
pub fn fallback_shift(m: &MatchSummary) -> f64 {
    let measured = m.clock_source.as_deref().is_some_and(|s| s != "guess");
    let zero = if measured { m.clock_zero_ms } else { None }.or_else(|| crate::autoclip::guess_zero(m));
    let late = match (zero, crate::autoclip::started_ms(m)) {
        (Some(z), Some(st)) if z >= st => ((z - st) as f64 / 1000.0).clamp(0.0, 240.0),
        _ => crate::autoclip::GUESS_LATE_MS as f64 / 1000.0,
    };
    late + GUESS_STREAM_DELAY_S
}

// ---------- worker ----------

/// Re-ask the server this often per unfinished match (VODs appear and grow).
const RECHECK: Duration = Duration::from_secs(10 * 60);
/// ...and this often while a streamer still has clips to come.
const RECHECK_PENDING: Duration = Duration::from_secs(3 * 60);
/// ...and this often while a streamer's VOD is being lined up (the scanner
/// takes well under a minute, so the answer is picked up soon after).
const RECHECK_CHECKING: Duration = Duration::from_secs(10);
const TICK: Duration = Duration::from_secs(20);
/// The worker's pace while something is being lined up.
const TICK_LINING_UP: Duration = Duration::from_secs(10);
/// Assumed time to save one clip until the first one has been timed.
const FIRST_CLIP_GUESS_S: f64 = 15.0;
const MAX_FAILURES: u32 = 3;
/// Checks with no streamer found before a match is marked done.
const NO_STREAMER_CHECKS: u32 = 2;

pub type StreamerListener = Box<dyn Fn(&MatchStreamers, Option<&ClipInfo>) + Send + Sync>;

#[derive(Clone)]
pub struct StreamerWorker {
    matches: MatchStore,
    store: StreamerStore,
    links: LinkStore,
    settings: Arc<Mutex<Settings>>,
    clip_root: Arc<Mutex<PathBuf>>,
    listener: Arc<StreamerListener>,
    busy: Arc<Mutex<()>>,
    /// Average seconds one clip took to save on this PC, for time estimates.
    clip_secs: Arc<Mutex<f64>>,
    /// Matches with nothing left to do: skipped without reading their file.
    settled: Arc<Mutex<std::collections::HashSet<String>>>,
}

impl StreamerWorker {
    pub fn new(matches: MatchStore, store: StreamerStore, links: LinkStore, settings: Settings, clip_root: PathBuf, listener: StreamerListener) -> Self {
        Self {
            matches,
            store,
            links,
            settings: Arc::new(Mutex::new(settings)),
            clip_root: Arc::new(Mutex::new(clip_root)),
            listener: Arc::new(listener),
            busy: Arc::new(Mutex::new(())),
            clip_secs: Arc::new(Mutex::new(FIRST_CLIP_GUESS_S)),
            settled: Arc::new(Mutex::new(Default::default())),
        }
    }

    pub fn update(&self, settings: Settings, clip_root: PathBuf) {
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = settings;
        *self.clip_root.lock().unwrap_or_else(|e| e.into_inner()) = clip_root;
    }

    pub fn all(&self) -> Vec<MatchStreamers> {
        self.matches.list().iter().map(|m| self.store.get(&m.id)).collect()
    }

    pub fn spawn(&self) {
        let me = self.clone();
        thread::Builder::new()
            .name("streamer-clips".into())
            .spawn(move || crate::keep_running(|| me.run()))
            .expect("spawn streamer worker");
        // During a match, its score goes to the server so streamers who save no VODs get recorded.
        crate::livescore::spawn(self.settings.clone());
    }

    fn run(&self) {
        loop {
            let s = self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
            // Without "grab right after the match", wait until the game is closed.
            let may_download = s.grab_after_match || !procs::game_running();
            let mut lining_up = false;
            if s.streamer_auto {
                let settled = self.settled.lock().unwrap_or_else(|e| e.into_inner()).clone();
                for m in self.matches.list().into_iter().filter(|m| !settled.contains(&m.id)) {
                    if let Err(e) = self.process(&m, false, may_download) {
                        eprintln!("streamer clips for {}: {e}", m.id);
                    }
                    lining_up |= self.store.get(&m.id).players.iter().any(|p| p.checking);
                }
            }
            thread::sleep(if lining_up { TICK_LINING_UP } else { TICK });
        }
    }

    /// Checks one match now (the "Check again" button).
    pub fn check_now(&self, match_id: &str) -> Result<MatchStreamers, String> {
        // Each match is checked by hand at most once: after a clean check
        // (automatic or manual) the app shows the result instead of the button.
        let known = self.store.get(match_id);
        if known.checked_ms.is_some() && known.error.is_none() {
            return Ok(known);
        }
        let m = self.matches.list().into_iter().find(|m| m.id == match_id).ok_or("Match not found")?;
        self.process(&m, true, true)?;
        Ok(self.store.get(match_id))
    }

    /// Adds a channel the user says belongs to a player in this match, and
    /// remembers it on this PC so later matches against them are checked too.
    /// `delay_sec`: the streamer's broadcast delay when the scoreboard scanner measured it.
    pub fn add_manual(&self, match_id: &str, puuid: &str, login: &str, delay_sec: Option<f64>) -> Result<MatchStreamers, String> {
        let s = self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let m = self.matches.list().into_iter().find(|m| m.id == match_id).ok_or("Match not found")?;
        let player = m.players.iter().find(|p| p.puuid == puuid).ok_or("Player not in this match")?;
        let login = clean_login(login).ok_or("That isn't a Twitch channel name.")?;
        let (hit, verify) = fetch_channel(&s.server_url, &m, puuid, &login)?;
        let hit = hit.ok_or_else(|| format!("{login} wasn't streaming during this match."))?;
        if let Some(why) = verify.rejection(&login) {
            return Err(why);
        }
        let me_player = find_me(&m, &s.riot_id);
        // Keep a delay measured earlier unless the scanner measured it now.
        let delay = delay_sec.or_else(|| self.links.all().into_iter().find(|l| l.login == login).map(|l| l.delay_sec)).unwrap_or(0.0).clamp(0.0, 300.0);
        self.links.save(puuid, &login, &player_label(player, me_player), delay);
        let _guard = self.busy.lock().unwrap_or_else(|e| e.into_inner());
        let mut state = self.store.get(&m.id);
        let me = me_player.map(|p| p.puuid.clone());
        // Replace whatever this player or this channel had before in this match.
        state.players.retain(|p| p.puuid != player.puuid && p.channel.login != login);
        merge_hits(&mut state, vec![hit], &m, me.as_deref(), &s);
        if let Some(p) = state.players.iter_mut().find(|p| p.puuid == player.puuid) {
            p.manual = true;
            p.delay_sec = delay;
            apply_verify(p, &verify);
        }
        state.suggested.retain(|x| x.login.to_lowercase() != login);
        state.finished = false;
        self.store.put(&state);
        (self.listener)(&state, None);
        drop(_guard);
        self.check_now(&m.id)
    }

    /// The user lined a streamer's clip up with theirs by hand: their clips
    /// really start `nudge_sec` later in the match than placed, so their VOD
    /// is shifted that much less. Clips still to come in this match (and a
    /// linked channel's later matches) use the corrected shift.
    pub fn resync(&self, match_id: &str, streamer: &str, nudge_sec: f64) {
        let _guard = self.busy.lock().unwrap_or_else(|e| e.into_inner());
        let mut state = self.store.get(match_id);
        let named = |p: &PlayerState| [&p.channel.login, &p.channel.display_name].iter().any(|n| n.eq_ignore_ascii_case(streamer));
        let Some(p) = state.players.iter_mut().find(|p| named(p)) else { return };
        let fallback = || self.matches.list().into_iter().find(|m| m.id == match_id).map_or(crate::autoclip::GUESS_LATE_MS as f64 / 1000.0 + GUESS_STREAM_DELAY_S, |m| fallback_shift(&m));
        let used = p.vod_shift_sec.unwrap_or_else(|| if p.delay_sec > 0.0 { p.delay_sec } else { fallback() });
        // At least a tenth of a second: 0 means "not measured" (the fallback).
        p.delay_sec = corrected_shift(used, nudge_sec);
        // Lined up by hand wins over what was read from the VOD.
        p.vod_shift_sec = p.vod_shift_sec.map(|_| p.delay_sec);
        let (login, delay) = (p.channel.login.clone(), p.delay_sec);
        crate::trail(&format!("streamer clips: {login} lined up by hand, {nudge_sec:+.1} s: shift {used:.1} -> {delay:.1} s"));
        self.store.put(&state);
        (self.listener)(&state, None);
        self.links.set_delay(&login, delay);
    }

    /// Channels the user linked, newest first.
    pub fn links(&self) -> Vec<Link> {
        let mut l = self.links.all();
        l.sort_by_key(|x| std::cmp::Reverse(x.added_ms));
        l
    }

    pub fn remove_link(&self, puuid: &str) {
        self.links.remove(puuid);
    }

    /// Players in this match the user linked before: ask whether their channel was live.
    fn check_links(&self, m: &MatchSummary, s: &Settings, me: Option<&str>, state: &mut MatchStreamers) {
        let links = self.links.all();
        for p in &m.players {
            if Some(p.puuid.as_str()) == me || state.players.iter().any(|x| x.puuid == p.puuid) {
                continue;
            }
            let Some(link) = links.iter().find(|l| l.puuid == p.puuid) else { continue };
            match fetch_channel(&s.server_url, m, &p.puuid, &link.login) {
                Ok((Some(_), v)) if v.rejection(&link.login).is_some() => {} // live, but in another game
                Ok((Some(hit), v)) => {
                    merge_hits(state, vec![hit], m, me, s);
                    if let Some(x) = state.players.iter_mut().find(|x| x.puuid == p.puuid) {
                        x.manual = true;
                        x.delay_sec = link.delay_sec;
                        apply_verify(x, &v);
                    }
                    self.links.mark_seen(&p.puuid);
                }
                Ok((None, _)) => {} // not streaming this time
                Err(e) => eprintln!("linked channel {}: {e}", link.login),
            }
        }
    }

    fn process(&self, m: &MatchSummary, force: bool, may_download: bool) -> Result<(), String> {
        let _guard = self.busy.lock().unwrap_or_else(|e| e.into_inner());
        let s = self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let mut state = self.store.get(&m.id);
        // A VOD still being lined up keeps the match going however old it is
        // (e.g. an old match checked again by hand), or it would never finish.
        let lining_up = state.players.iter().any(|p| p.checking);
        if force {
            self.settled.lock().unwrap_or_else(|e| e.into_inner()).remove(&m.id);
        }
        if state.finished && !force && !lining_up {
            if state.players.iter().any(|p| p.status == StreamerStatus::Working) {
                settle_stuck(&mut state, find_me(m, &s.riot_id).is_some());
                self.store.put(&state);
                (self.listener)(&state, None);
            }
            self.settled.lock().unwrap_or_else(|e| e.into_inner()).insert(m.id.clone());
            return Ok(());
        }
        let started = time::OffsetDateTime::parse(&m.started_at, &time::format_description::well_known::Rfc3339)
            .map(|t| (t.unix_timestamp_nanos() / 1_000_000) as u64)
            .unwrap_or(0);
        let window_ms = u64::from(s.vod_wait_hours) * 3_600_000;
        if !force && !lining_up && now_ms().saturating_sub(started) > window_ms + m.length_ms {
            state.finished = true;
            let me_known = find_me(m, &s.riot_id).is_some();
            settle_stuck(&mut state, me_known);
            self.store.put(&state);
            self.settled.lock().unwrap_or_else(|e| e.into_inner()).insert(m.id.clone());
            return Ok(());
        }
        let me = find_me(m, &s.riot_id).map(|p| p.puuid.clone());

        // Ask the server (at most every RECHECK, unless forced).
        // While clips are still to come (VOD still growing), ask more often.
        let pending = state.players.iter().any(|p| p.status == StreamerStatus::Working);
        let every = if lining_up { RECHECK_CHECKING } else if pending { RECHECK_PENDING } else { RECHECK };
        let due = force || state.checked_ms.is_none_or(|t| now_ms().saturating_sub(t) >= every.as_millis() as u64);
        if due {
            let mut scanner_pending = false;
            match fetch_streamers(&s.server_url, m, me.as_deref()) {
                Ok(check) => {
                    // The server's latest answer is the truth for name-only finds.
                    let linked: Vec<String> = self.links.all().into_iter().map(|l| l.puuid).collect();
                    drop_unreported(&mut state, &check.hits, &linked);
                    merge_hits(&mut state, check.hits, m, me.as_deref(), &s);
                    // Scanner finds not yet linked to a player (and not one the user already linked).
                    let linked: Vec<String> = state.players.iter().map(|p| p.channel.login.to_lowercase()).collect();
                    state.suggested = check.suggested.into_iter().filter(|x| !linked.contains(&x.login.to_lowercase())).collect();
                    scanner_pending = check.scanner_pending;
                    state.error = None;
                }
                Err(e) => state.error = Some(e),
            }
            // Channels you linked before (smurfs, odd names). Checked on the
            // first two checks only, like everything else, so it stays cheap.
            if state.checks < NO_STREAMER_CHECKS {
                self.check_links(m, &s, me.as_deref(), &mut state);
            }
            state.checked_ms = Some(now_ms());
            // While the scanner is still checking, this check doesn't count towards "nobody was streaming".
            if !scanner_pending {
                state.checks += 1;
            }
            self.store.put(&state);
            (self.listener)(&state, None);
        }

        // Linked channels whose VOD is still being compared with this match.
        if due {
            for p in state.players.iter_mut().filter(|p| p.checking) {
                if let Ok((_, v)) = fetch_channel(&s.server_url, m, &p.puuid, &p.channel.login) {
                    apply_verify(p, &v);
                }
            }
        }

        if let Some(me) = me.as_deref() {
            if may_download {
                self.download_fights(m, me, &s, &mut state);
            }
        }

        // Count fights again: an older answer may have come in before your Riot ID matched.
        if let Some(me) = me.as_deref() {
            for p in state.players.iter_mut().filter(|p| p.status == StreamerStatus::Working) {
                p.fights = windows(m, me, &p.puuid, &s).len() as u32;
            }
        }
        settle_stuck(&mut state, me.is_some());
        // Done when every streamer is settled and no VOD is still growing.
        // Most matches have no streamers at all: two clean checks (10 min
        // apart) are enough, so they aren't re-checked for an hour.
        let settled = state.players.iter().all(|p| p.status != StreamerStatus::Working);
        let nobody_streaming = state.players.is_empty() && state.suggested.is_empty() && state.checks >= NO_STREAMER_CHECKS && state.error.is_none();
        let all_done = settled && state.checked_ms.is_some() && state.error.is_none() && now_ms().saturating_sub(started) > m.length_ms + 3_600_000;
        if nobody_streaming || all_done {
            state.finished = true;
            settle_stuck(&mut state, me.is_some());
        }
        if state.finished && !state.players.iter().any(|p| p.checking) {
            self.settled.lock().unwrap_or_else(|e| e.into_inner()).insert(m.id.clone());
        }
        self.store.put(&state);
        (self.listener)(&state, None);
        Ok(())
    }

    fn download_fights(&self, m: &MatchSummary, me: &str, s: &Settings, state: &mut MatchStreamers) {
        let (Some(ytdlp), Some(ff)) = (locate_ytdlp(), ffmpeg::locate()) else {
            state.error = Some("yt-dlp or FFmpeg is missing. Reinstall CrossPOV.".into());
            return;
        };
        let todo: Vec<usize> = (0..state.players.len())
            .filter(|&i| state.players[i].status == StreamerStatus::Working && !state.players[i].checking && state.players[i].vod.is_some())
            .collect();
        if todo.is_empty() {
            return;
        }
        // Several streamers at once: each clip waits mostly on the network, so
        // a few in parallel finish much sooner without loading the PC.
        let shared = Mutex::new(std::mem::take(state));
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..todo.len().min(PARALLEL_STREAMERS) {
                scope.spawn(|| loop {
                    let n = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let Some(&i) = todo.get(n) else { break };
                    self.download_player(i, m, me, s, &shared, &ytdlp, &ff);
                });
            }
        });
        *state = shared.into_inner().unwrap_or_else(|e| e.into_inner());
    }

    /// Reads how late the match is in their VOD from the VOD itself (once per
    /// streamer and match; again later if their live VOD hasn't reached their
    /// kills yet). Returns the player as updated.
    #[allow(clippy::too_many_arguments)]
    fn read_vod_shift(&self, i: usize, m: &MatchSummary, p: &PlayerState, vod: &Vod, s: &Settings, tools: (&Path, &Path), shared: &Mutex<MatchStreamers>) -> PlayerState {
        let (ytdlp, ff) = tools;
        let guess = if p.delay_sec > 0.0 { p.delay_sec } else { fallback_shift(m) };
        let recording = is_recording_url(&vod.url, &s.server_url);
        if !recording && !is_twitch_vod_url(&vod.url) {
            return p.clone(); // the download says why
        }
        let playlist = std::cell::OnceCell::new();
        let fetch = |from: f64, to: f64, out: &Path| -> Result<(), String> {
            let pl = playlist.get_or_init(|| if recording { Ok(vod.url.clone()) } else { fastvod::playlist_url(ytdlp, &vod.url, crate::vodsync::FORMAT) });
            fastvod::fetch_clip(&agent(), pl.as_ref().map_err(|e| e.clone())?, from, to, ff, out)
        };
        let dir = std::env::temp_dir().join(format!("crosspov-vodsync-{}", file_safe(&p.channel.login, 40)));
        let result = crate::vodsync::measure(m, &p.puuid, guess, vod.offset_sec, vod.available_sec(now_ms()), ff, &dir, &fetch);
        let _ = fs::remove_dir_all(&dir);
        let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
        let pl = &mut st.players[i];
        match &result {
            Ok(shift) => {
                crate::trail(&format!("streamer clips: {}: read from their VOD, it's {shift:.1} s late (was guessing {guess:.1} s)", p.channel.login));
                pl.vod_shift_sec = Some(*shift);
                pl.vod_synced = true;
            }
            Err(why) if why == crate::vodsync::NOT_YET && vod.live => {}
            Err(why) => {
                crate::trail(&format!("streamer clips: {}: couldn't read the delay from their VOD ({why}), guessing {guess:.1} s", p.channel.login));
                pl.vod_synced = true;
            }
        }
        pl.clone()
    }

    /// Clips one streamer's side of your fights. Holds the lock only to read
    /// or record progress, never while downloading.
    #[allow(clippy::too_many_arguments)]
    fn download_player(&self, i: usize, m: &MatchSummary, me: &str, s: &Settings, shared: &Mutex<MatchStreamers>, ytdlp: &Path, ff: &Path) {
        let lock = || shared.lock().unwrap_or_else(|e| e.into_inner());
        let root = self.clip_root.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let out_dir = root.join(STREAMER_CLIPS);
        let p = lock().players[i].clone();
        let Some(vod) = p.vod.clone() else { return };
        let windows = windows(m, me, &p.puuid, s);
        if windows.is_empty() {
            lock().players[i].status = StreamerStatus::NoFights;
            return;
        }
        let mut waiting = false;
        // Fast path: the VOD's chunk playlist, asked of yt-dlp once per streamer.
        let mut fast_playlist: Option<Result<String, String>> = None;
        let p = if p.vod_synced { p } else { self.read_vod_shift(i, m, &p, &vod, s, (ytdlp, ff), shared) };
        let measured = p.vod_shift_sec.is_some() || p.delay_sec > 0.0;
        let late = p.vod_shift_sec.unwrap_or(if p.delay_sec > 0.0 { p.delay_sec } else { fallback_shift(m) });
        // A guessed shift can be off: take a little more on both sides.
        let pad = if measured { 0.0 } else { GUESS_PAD_S };
        let per_clip = *self.clip_secs.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut st = lock();
            st.players[i].eta_sec = eta(&windows, &st.players[i].done, vod.offset_sec + late + pad, vod.available_sec(now_ms()), per_clip);
            (self.listener)(&st, None);
        }
        for w in &windows {
            if p.done.contains(&w.key()) {
                continue;
            }
            let clip_started = std::time::Instant::now();
            crate::trail(&format!("streamer clip: {} round {}", p.channel.login, w.round + 1));
            // Agent select and their broadcast delay put each moment this much later in the VOD.
            let shift = vod.offset_sec + late;
            let (from, to) = (shift + (w.start - pad).max(0.0), shift + w.end + pad);
            if from < 0.0 {
                continue; // Moment happened before their stream began.
            }
            if to > vod.available_sec(now_ms()) {
                waiting = true; // VOD hasn't caught up yet (still live / processing).
                continue;
            }
            let recording = is_recording_url(&vod.url, &s.server_url);
            if !is_twitch_vod_url(&vod.url) && !recording {
                let mut st = lock();
                st.players[i].status = StreamerStatus::Failed;
                st.players[i].message = Some("The server sent an unexpected video link, so nothing was downloaded.".into());
                break;
            }
            let _ = fs::create_dir_all(&out_dir);
            let short = file_safe(&m.id, 8);
            let stem = out_dir.join(format!("{}_R{}_{}_{}", file_safe(&p.channel.login, 40), w.round + 1, w.clutch.as_deref().unwrap_or(w.moment.slug()), short));
            let clip_path = stem.with_extension("mp4");
            // A recording is already a chunk playlist: no yt-dlp needed to find one.
            let playlist = fast_playlist.get_or_insert_with(|| if recording { Ok(vod.url.clone()) } else { fastvod::playlist_url(ytdlp, &vod.url, ytdlp_format(s.download_quality)) });
            let slow = || download(ytdlp, ff, ytdlp_args(&vod.url, from, to, s.download_quality, ff, &stem));
            let result = match playlist {
                // The fast way; if a chunk or the cut fails, the slower way, one chunk at a time.
                Ok(pl) => fastvod::fetch_clip(&agent(), pl, from, to, ff, &clip_path).or_else(|e| {
                    eprintln!("fast download failed ({e}), using yt-dlp");
                    slow()
                }),
                // yt-dlp couldn't get the VOD: sub-only or deleted would fail the slow way too.
                Err(e) => match classify_error(e) {
                    err @ (DownloadError::SubOnly | DownloadError::Gone) => Err(err),
                    _ => slow(),
                },
            };
            match result {
                Ok(()) => {
                    let clip = stem.with_extension("mp4");
                    let thumb = clips::thumb_path(&root, &clip);
                    if let Some(dir) = thumb.parent() {
                        let _ = fs::create_dir_all(dir);
                    }
                    let _ = Command::new(ff)
                        .args(ffmpeg::thumbnail_args(&clip, &thumb))
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .background()
                        .status();
                    let meta = ClipMeta {
                        duration_sec: Some(to - from),
                        streamer: Some(p.channel.display_name.clone()),
                        round: Some(w.round + 1),
                        moment: Some(w.label()),
                        map: Some(m.map.clone()),
                        match_id: Some(m.id.clone()),
                        match_start_sec: Some(from - shift),
                        vod_url: Some(vod.url.clone()),
                        vod_start_sec: Some(from),
                        game: Some("VALORANT".into()),
                        made_ms: None,
                        ..ClipMeta::default()
                    };
                    clips::write_meta(&root, &clip, &meta);
                    // Learn how long a clip takes here, for the next estimates.
                    let took = clip_started.elapsed().as_secs_f64();
                    let avg = {
                        let mut a = self.clip_secs.lock().unwrap_or_else(|e| e.into_inner());
                        *a = *a * 0.6 + took * 0.4;
                        *a
                    };
                    let info = clips::info(&root, &clip, clips::ClipKind::Theirs);
                    let mut st = lock();
                    let pl = &mut st.players[i];
                    pl.done.push(w.key());
                    pl.clips += 1;
                    pl.eta_sec = eta(&windows, &pl.done, vod.offset_sec + late + pad, vod.available_sec(now_ms()), avg);
                    if let Some(info) = info {
                        (self.listener)(&st, Some(&info));
                    }
                }
                Err(DownloadError::SubOnly) => {
                    lock().players[i].status = StreamerStatus::SubOnly;
                    break;
                }
                Err(DownloadError::Gone) => {
                    let mut st = lock();
                    st.players[i].status = StreamerStatus::Failed;
                    st.players[i].message = Some("The VOD isn't available any more.".into());
                    break;
                }
                Err(DownloadError::Other(e)) => {
                    let mut st = lock();
                    let pl = &mut st.players[i];
                    pl.failures += 1;
                    pl.message = Some(e);
                    if pl.failures >= MAX_FAILURES {
                        pl.status = StreamerStatus::Failed;
                    }
                    break;
                }
            }
        }
        let mut st = lock();
        let pl = &mut st.players[i];
        if pl.status == StreamerStatus::Working && !waiting && windows.iter().all(|w| pl.done.contains(&w.key())) {
            pl.status = StreamerStatus::Clipped;
        }
        if pl.status != StreamerStatus::Working {
            pl.eta_sec = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::matches::{MatchKill, MatchPlayer, MatchRound};

    fn five_sec() -> Settings {
        Settings { seconds_before: 5, seconds_after: 5, ..Settings::default() }
    }

    #[test]
    fn lining_up_by_hand_corrects_the_shift() {
        // Their clip had to start 5 s later: the VOD was shifted 5 s less.
        assert_eq!(corrected_shift(75.0, 5.0), 70.0);
        assert_eq!(corrected_shift(80.0, -2.5), 82.5);
        // Never 0 ("not measured") and never past what the scanner allows.
        assert_eq!(corrected_shift(3.0, 10.0), 0.1);
        assert_eq!(corrected_shift(299.0, -5.0), 300.0);
    }

    #[test]
    fn every_fight_gets_its_own_clip_with_the_chosen_padding() {
        // Kill at 30 s and death at 150 s, 60 s each side: two clips, each
        // centred on its fight, never one long clip of everything between.
        let w = fight_windows(&sample(), "me", "st", &Settings::default());
        assert_eq!(w.len(), 2);
        assert_eq!((w[0].start, w[0].end, w[0].moment), (0.0, 90.0, Moment::YouKilled), "30 s before the kill is all the match has");
        assert_eq!((w[1].start, w[1].end, w[1].moment), (90.0, 210.0, Moment::KilledYou));
        // Two fights 50 s apart in one round overlap but stay separate clips.
        let mut m = sample();
        m.kills.push(kill(1, 200_000, "me", "st"));
        m.kills.sort_by_key(|k| k.at_ms);
        let s = Settings { seconds_before: 30, seconds_after: 30, ..Settings::default() };
        let w = fight_windows(&m, "me", "st", &s);
        assert_eq!(w.len(), 3);
        for win in &w[1..] {
            assert_eq!(win.end - win.start, 60.0, "exactly before + after");
        }
        assert_eq!((w[2].start, w[2].end), (170.0, 230.0));
    }

    #[test]
    fn padding_settings_are_used() {
        for (before, after) in [(15, 15), (60, 60), (120, 30), (0, 120)] {
            let s = Settings { seconds_before: before, seconds_after: after, ..Settings::default() };
            let w = fight_windows(&sample(), "me", "st", &s);
            let death = w.iter().find(|w| w.moment == Moment::KilledYou).unwrap();
            assert_eq!((death.start, death.end), (150.0 - f64::from(before), 150.0 + f64::from(after)));
        }
    }

    fn kill(round: u32, at: u64, killer: &str, victim: &str) -> MatchKill {
        MatchKill { round, at_ms: at, in_round_ms: 0, killer: killer.into(), victim: victim.into(), weapon: None }
    }

    fn sample() -> MatchSummary {
        let p = |id: &str, name: &str| MatchPlayer {
            puuid: id.into(),
            name: name.into(),
            tag: "1".into(),
            team: "x".into(),
            agent: "Jett".into(),
            kills: 0,
            deaths: 0,
            assists: 0,
        };
        MatchSummary {
            id: "0b6d5e1f-1a2b-4c3d-8e9f-0123456789ab".into(),
            map: "Ascent".into(),
            mode: "Competitive".into(),
            region: "eu".into(),
            started_at: "2026-11-24T19:00:00Z".into(),
            length_ms: 1_800_000,
            teams: vec![],
            players: vec![p("me", "Me"), p("st", "streamer")],
            rounds: vec![
                MatchRound { index: 0, winner: None, start_ms: Some(5_000) },
                MatchRound { index: 1, winner: None, start_ms: Some(110_000) },
            ],
            kills: vec![
                kill(0, 30_000, "me", "st"),
                kill(0, 33_000, "other", "me"),
                kill(1, 150_000, "st", "me"),
                kill(1, 152_000, "me", "other"),
            ],
            clock_zero_ms: None,
            clock_source: None,
            clock_version: 0,
            auto_clip_note: None,
            pc_clock_ahead_ms: None,
        }
    }

    #[test]
    fn finds_fights_between_you_and_the_streamer() {
        let s = five_sec(); // 5 s before, 5 s after
        let w = fight_windows(&sample(), "me", "st", &s);
        assert_eq!(w.len(), 2);
        assert_eq!((w[0].start, w[0].end, w[0].moment), (25.0, 35.0, Moment::YouKilled));
        assert_eq!((w[1].start, w[1].end, w[1].moment, w[1].round), (145.0, 155.0, Moment::KilledYou, 1));
    }

    #[test]
    fn respects_which_moments_to_clip() {
        let s = Settings { clip_you_killed: false, ..five_sec() };
        let w = fight_windows(&sample(), "me", "st", &s);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].moment, Moment::KilledYou);
    }

    #[test]
    fn can_skip_deaths_to_the_streamer() {
        let s = Settings { clip_killed_you: false, ..five_sec() };
        let w = fight_windows(&sample(), "me", "st", &s);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].moment, Moment::YouKilled);
        // Whole-round mode must skip rounds where the only fight was them killing you.
        let whole = Settings { clip_whole_round: true, ..s };
        assert!(fight_windows(&sample(), "me", "st", &whole).iter().all(|w| w.round != 1));
    }

    #[test]
    fn a_trade_is_one_clip() {
        let mut m = sample();
        m.kills.push(kill(0, 36_000, "st", "me"));
        m.kills.sort_by_key(|k| k.at_ms);
        let w = fight_windows(&m, "me", "st", &five_sec());
        assert_eq!((w[0].start, w[0].end, w[0].moment), (25.0, 41.0, Moment::Trade), "kill at 30s and death at 36s: one clip");
        assert_eq!(w.len(), 2);
    }

    #[test]
    fn whole_rounds_use_round_start_and_next_round() {
        let s = Settings { clip_whole_round: true, ..Settings::default() };
        let w = fight_windows(&sample(), "me", "st", &s);
        assert_eq!(w.len(), 2);
        assert_eq!((w[0].start, w[0].end), (5.0, 110.0));
        assert_eq!((w[1].start, w[1].end), (110.0, 157.0), "last round ends 5 s after its last kill");
    }

    #[test]
    fn ytdlp_downloads_only_the_section() {
        let a = ytdlp_args("https://www.twitch.tv/videos/1", 3625.0, 3635.5, DownloadQuality::P1080, Path::new("/x/ffmpeg"), Path::new("/c/vs_st"));
        let j = a.join(" ");
        assert!(j.contains("--download-sections *3625.0-3635.5"), "{j}");
        assert!(j.contains("-f best[height<=1080]/best"));
        assert!(j.contains("-o /c/vs_st.%(ext)s"));
        assert!(j.ends_with("-- https://www.twitch.tv/videos/1"), "the URL can never be read as an option");
    }

    #[test]
    fn reads_scanner_suggestions_from_the_server() {
        let body = r#"{"matchId":"m","streamers":[],"suggested":[{"login":"streamer_x","team":"Red","delaySec":30}],"scanner":"done"}"#;
        let r: StreamersResponse = serde_json::from_str(body).unwrap();
        assert_eq!(r.suggested, vec![Suggested { login: "streamer_x".into(), display_name: None, team: "Red".into(), delay_sec: Some(30.0), no_vod: false }]);
        let no_vod: StreamersResponse = serde_json::from_str(r#"{"matchId":"m","streamers":[],"suggested":[{"login":"c1zot","team":"Blue","noVod":true}],"scanner":"done"}"#).unwrap();
        assert!(no_vod.suggested[0].no_vod, "a streamer who saves no VODs is still shown");
        // Older servers send neither field.
        let old: StreamersResponse = serde_json::from_str(r#"{"streamers":[]}"#).unwrap();
        assert!(old.suggested.is_empty() && old.scanner.is_none());
    }

    #[test]
    fn a_linked_channel_from_another_game_gets_no_clips() {
        let body = r#"{"streamers":[],"verify":{"verdict":"different"}}"#;
        let r: StreamersResponse = serde_json::from_str(body).unwrap();
        let v = r.verify.unwrap();
        assert!(v.rejection("wtfslump").unwrap().contains("different game"));
        let mut p = PlayerState {
            puuid: "p".into(),
            name: "x".into(),
            channel: Channel { id: "1".into(), login: "wtfslump".into(), display_name: "wtfslump".into(), avatar: None },
            vod: None,
            status: StreamerStatus::Working,
            clips: 0,
            fights: 2,
            done: Vec::new(),
            failures: 0,
            message: None,
            manual: true,
            delay_sec: 0.0,
            checking: false,
            eta_sec: None,
            vod_shift_sec: None,
            vod_synced: false,
        };
        // Still reading their VOD: wait, download nothing.
        apply_verify(&mut p, &VerifyInfo { verdict: "pending".into(), delay_sec: None });
        assert!(p.checking && p.status == StreamerStatus::Working);
        // Confirmed: go, with the delay the scanner measured.
        apply_verify(&mut p, &VerifyInfo { verdict: "match".into(), delay_sec: Some(30.0) });
        assert!(!p.checking && p.message.is_none());
        assert_eq!(p.delay_sec, 30.0);
        // Another game, or the wrong side: stopped with the reason.
        apply_verify(&mut p, &v);
        assert_eq!(p.status, StreamerStatus::Failed);
        assert!(p.message.as_deref().unwrap().contains("different game"));
        let other = VerifyInfo { verdict: "otherTeam".into(), delay_sec: None };
        assert!(other.rejection("x").unwrap().contains("other team"));
        // Can't tell (HUD hidden, scanner down, older server): links work as before.
        for verdict in ["unknown", "off"] {
            assert!(VerifyInfo { verdict: verdict.into(), delay_sec: None }.rejection("x").is_none());
        }
        let old: StreamersResponse = serde_json::from_str(r#"{"streamers":[]}"#).unwrap();
        assert!(old.verify.is_none());
    }

    #[test]
    fn estimates_the_time_left() {
        let w = |start: f64, round: u32| Window { start, end: start + 120.0, round, moment: Moment::YouKilled, clutch: None };
        let windows = vec![w(100.0, 1), w(400.0, 3), w(900.0, 7)];
        // VOD covers everything: 3 clips at 15 s each.
        assert_eq!(eta(&windows, &[], 80.0, 99_999.0, 15.0), Some(45));
        // One done: 2 left.
        assert_eq!(eta(&windows, &[windows[0].key()], 80.0, 99_999.0, 15.0), Some(30));
        // Live stream: the last fight ends at 80 + 1020 = 1100 s into the VOD, which has 1000 s so far.
        assert_eq!(eta(&windows, &[], 80.0, 1000.0, 15.0), Some(100 + 45));
        // All done: nothing to show.
        let all: Vec<String> = windows.iter().map(|x| x.key()).collect();
        assert_eq!(eta(&windows, &all, 80.0, 0.0, 15.0), None);
    }

    #[test]
    fn a_live_vod_counts_as_long_as_the_stream_so_far() {
        let started = "2026-11-24T19:00:00Z";
        let vod = Vod { id: "1".into(), url: String::new(), started_at: started.into(), duration_sec: 600.0, offset_sec: 0.0, live: true };
        let two_hours_later = 1_795_546_800_000 + 7_200_000; // 2026-11-24T19:00:00Z + 2 h, in ms
        assert_eq!(vod.available_sec(two_hours_later), 7_200.0 - LIVE_VOD_LAG_S, "doesn't wait for the server's 600 s");
        let ended = Vod { live: false, ..vod };
        assert_eq!(ended.available_sec(two_hours_later), 600.0, "a finished VOD is as long as Twitch says");
    }

    #[test]
    fn cleans_typed_channel_names() {
        assert_eq!(clean_login("https://www.twitch.tv/Some_Streamer/videos").as_deref(), Some("some_streamer"));
        assert_eq!(clean_login("twitch.tv/abc?x=1").as_deref(), Some("abc"));
        assert_eq!(clean_login("  Name123 ").as_deref(), Some("name123"));
        assert_eq!(clean_login("ab"), None);
        assert_eq!(clean_login("../etc"), None);
    }

    #[test]
    fn links_are_remembered_and_removed() {
        let path = std::env::temp_dir().join(format!("crosspov-links-{}.json", std::process::id()));
        let store = LinkStore::new(path.clone());
        store.save("p1", "streamer_one", "Enemy · Raze", 0.0);
        store.save("p2", "other", "Teammate · Sova", 30.0);
        store.save("p1", "renamed", "Enemy · Raze", 0.0);
        let all = store.all();
        assert_eq!(all.len(), 2, "one link per player");
        store.save("p3", "renamed", "Enemy · Jett", 0.0);
        assert!(store.all().iter().all(|l| l.puuid != "p1"), "one player per channel: relinking moves it");
        store.save("p1", "renamed", "Enemy · Raze", 0.0);
        assert_eq!(all.iter().find(|l| l.puuid == "p1").unwrap().login, "renamed");
        store.mark_seen("p2");
        assert_eq!(store.all().iter().find(|l| l.puuid == "p2").unwrap().seen, 1);
        store.remove("p1");
        assert_eq!(store.all().len(), 1);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn only_twitch_vod_links_and_safe_file_names() {
        assert!(is_twitch_vod_url("https://www.twitch.tv/videos/2290000000"));
        let rec = "https://crosspov.com/api/rec/0123456789abcdef0123456789abcdef/index.m3u8";
        assert!(is_recording_url(rec, "https://crosspov.com"));
        assert!(is_recording_url(rec, "https://crosspov.com/"));
        assert!(!is_recording_url(rec, "https://other.example"), "only from the app's own server");
        assert!(!is_recording_url("https://crosspov.com/api/rec/../../x/index.m3u8", "https://crosspov.com"));
        assert!(!is_recording_url("http://crosspov.com/api/rec/0123456789abcdef0123456789abcdef/index.m3u8", "http://crosspov.com"), "https only");
        assert!(!is_twitch_vod_url(rec), "not a Twitch link");
        for bad in ["--exec calc", "https://evil.example/videos/1", "https://www.twitch.tv/videos/1?x=--exec", "https://www.twitch.tv/videos/", "file:///c/x"] {
            assert!(!is_twitch_vod_url(bad), "{bad}");
        }
        assert_eq!(file_safe("../../Windows/x", 40), "Windowsx");
        assert_eq!(file_safe("streamer_two", 40), "streamer_two");
        assert_eq!(file_safe("..", 40), "unknown");
    }

    /// Runs the real yt-dlp + FFmpeg download path against an HLS stream named
    /// by CROSSPOV_TEST_HLS (Twitch VODs are HLS) and checks only the
    /// requested seconds come back as a playable MP4.
    #[test]
    fn downloads_just_the_section() {
        let Ok(url) = std::env::var("CROSSPOV_TEST_HLS") else { return };
        let (ytdlp, ff) = (locate_ytdlp().expect("yt-dlp"), ffmpeg::locate().expect("ffmpeg"));
        let dir = std::env::temp_dir().join(format!("crosspov-ytdlp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let stem = dir.join("vs_test_R1_killed-you");
        let args = ytdlp_args(&url, 20.0, 30.0, DownloadQuality::Source, &ff, &stem);
        download(&ytdlp, &ff, args).expect("download");
        let clip = stem.with_extension("mp4");
        assert!(clip.is_file(), "mp4 written");
        let out = Command::new(&ff).args(["-hide_banner", "-i"]).arg(&clip).output().unwrap();
        let info = String::from_utf8_lossy(&out.stderr);
        let dur = info.lines().find(|l| l.contains("Duration:")).unwrap_or("").to_string();
        assert!(dur.contains("00:00:10") || dur.contains("00:00:11") || dur.contains("00:00:09"), "{dur}");
        assert!(info.contains("Video: h264") && info.contains("Audio: aac"), "{info}");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn classifies_ytdlp_errors() {
        assert_eq!(classify_error("ERROR: [twitch:vod] 123: This video is only available for subscribers"), DownloadError::SubOnly);
        assert_eq!(classify_error("ERROR: Video 123 does not exist"), DownloadError::Gone);
        assert!(matches!(classify_error("ERROR: network\nERROR: timed out"), DownloadError::Other(m) if m == "ERROR: timed out"));
    }

    #[test]
    fn a_match_with_no_streamers_is_done_after_two_checks() {
        let dir = std::env::temp_dir().join(format!("crosspov-nostreamers-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let m = sample();
        let store = StreamerStore::new(dir.clone());
        // Two clean checks, no streamers found.
        store.put(&MatchStreamers { match_id: m.id.clone(), checked_ms: Some(now_ms()), checks: 2, ..Default::default() });
        let st = store.get(&m.id);
        let nobody = st.players.is_empty() && st.checks >= NO_STREAMER_CHECKS && st.error.is_none();
        assert!(nobody);
        // Older saved state without the counter still loads (counts as 0).
        fs::write(dir.join(format!("{}.streamers.json", m.id)), br#"{"matchId":"x","checkedMs":1,"error":null,"players":[],"finished":false}"#).unwrap();
        assert_eq!(store.get(&m.id).checks, 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn stuck_streamers_are_settled() {
        let mut state = MatchStreamers::default();
        let mk = |puuid: &str, fights: u32, clips: u32| PlayerState {
            puuid: puuid.into(),
            name: puuid.into(),
            channel: Channel { id: "1".into(), login: puuid.into(), display_name: puuid.into(), avatar: None },
            status: StreamerStatus::Working,
            vod: None,
            clips,
            fights,
            done: Vec::new(),
            failures: 0,
            message: None,
            manual: false,
            delay_sec: 0.0,
            checking: false,
            eta_sec: Some(30),
            vod_shift_sec: None,
            vod_synced: false,
        };
        let mut other = MatchStreamers { players: vec![mk("x", 0, 0)], ..Default::default() };
        settle_stuck(&mut other, false);
        assert_eq!(other.players[0].status, StreamerStatus::Failed, "not your match: don't wait for ever");
        state.players = vec![mk("a", 0, 0), mk("b", 2, 1), mk("c", 2, 0)];
        settle_stuck(&mut state, true);
        assert_eq!(state.players[0].status, StreamerStatus::NoFights);
        assert_eq!(state.players[1].status, StreamerStatus::Working);
        state.finished = true;
        settle_stuck(&mut state, true);
        assert_eq!(state.players[1].status, StreamerStatus::Clipped);
        assert_eq!(state.players[2].status, StreamerStatus::Failed);
        assert!(state.players.iter().all(|p| p.eta_sec.is_none()));
    }

    #[test]
    fn merging_server_hits_counts_fights() {
        let m = sample();
        let mut state = MatchStreamers { match_id: m.id.clone(), ..Default::default() };
        let hit = StreamerHit {
            puuid: "st".into(),
            name: "streamer".into(),
            tag: "1".into(),
            channel: Channel { id: "9".into(), login: "streamer".into(), display_name: "Streamer".into(), avatar: None },
            vod: Some(Vod { id: "v".into(), url: "u".into(), started_at: "".into(), duration_sec: 7200.0, offset_sec: 3600.0, live: true }),
            live_game: Some("VALORANT".into()),
            verify: None,
        };
        merge_hits(&mut state, vec![hit.clone()], &m, Some("me"), &five_sec());
        assert_eq!(state.players.len(), 1);
        assert_eq!(state.players[0].fights, 2);
        assert_eq!(state.players[0].status, StreamerStatus::Working);
        // A later answer updates, never duplicates.
        merge_hits(&mut state, vec![hit.clone()], &m, Some("me"), &five_sec());
        assert_eq!(state.players.len(), 1);
        // The scanner still measuring their VOD's shift: hold the downloads...
        let pending = StreamerHit { verify: Some(VerifyInfo { verdict: "pending".into(), delay_sec: None }), ..hit.clone() };
        merge_hits(&mut state, vec![pending], &m, Some("me"), &five_sec());
        assert!(state.players[0].checking);
        // ...then cut with it.
        let measured = StreamerHit { verify: Some(VerifyInfo { verdict: "match".into(), delay_sec: Some(74.0) }), ..hit };
        merge_hits(&mut state, vec![measured], &m, Some("me"), &five_sec());
        assert!(!state.players[0].checking);
        assert_eq!(state.players[0].delay_sec, 74.0);
    }

    #[test]
    fn a_streamer_you_never_fought_is_settled_without_lining_up() {
        let m = sample();
        let mut state = MatchStreamers { match_id: m.id.clone(), ..Default::default() };
        // A teammate: no kills between you two, while the scanner would still be measuring.
        let mate = StreamerHit {
            puuid: "mate".into(),
            name: "mate".into(),
            tag: "1".into(),
            channel: Channel { id: "8".into(), login: "mate".into(), display_name: "Mate".into(), avatar: None },
            vod: Some(Vod { id: "v".into(), url: "u".into(), started_at: "".into(), duration_sec: 7200.0, offset_sec: 3600.0, live: true }),
            live_game: Some("VALORANT".into()),
            verify: Some(VerifyInfo { verdict: "pending".into(), delay_sec: None }),
        };
        merge_hits(&mut state, vec![mate.clone()], &m, Some("me"), &five_sec());
        assert_eq!(state.players[0].status, StreamerStatus::NoFights);
        assert!(!state.players[0].checking, "nothing to wait for");
        merge_hits(&mut state, vec![mate], &m, Some("me"), &five_sec());
        assert_eq!(state.players.len(), 1);
        assert_eq!(state.players[0].status, StreamerStatus::NoFights);
    }

    fn name_hit(puuid: &str, login: &str) -> StreamerHit {
        StreamerHit {
            puuid: puuid.into(),
            name: login.into(),
            tag: "0172".into(),
            channel: Channel { id: login.into(), login: login.into(), display_name: login.into(), avatar: None },
            vod: Some(Vod { id: "v".into(), url: "u".into(), started_at: "".into(), duration_sec: 7200.0, offset_sec: 3600.0, live: false }),
            live_game: Some("VALORANT".into()),
            verify: None,
        }
    }

    #[test]
    fn a_recheck_drops_a_name_only_streamer_the_server_no_longer_reports() {
        let m = sample();
        let mut state = MatchStreamers { match_id: m.id.clone(), ..Default::default() };
        // deku#0172 was matched to twitch.tv/deku, a Deadlock channel.
        merge_hits(&mut state, vec![name_hit("mate", "deku"), name_hit("st", "streamer")], &m, Some("me"), &five_sec());
        assert_eq!(state.players.len(), 2);
        // The fixed server answers without deku.
        let hits = vec![name_hit("st", "streamer")];
        drop_unreported(&mut state, &hits, &[]);
        merge_hits(&mut state, hits, &m, Some("me"), &five_sec());
        assert_eq!(state.players.len(), 1);
        assert_eq!(state.players[0].channel.login, "streamer");
        // An empty answer drops them all.
        drop_unreported(&mut state, &[], &[]);
        assert!(state.players.is_empty());
    }

    #[test]
    fn a_recheck_keeps_linked_channels_and_saved_clips() {
        let m = sample();
        let mut state = MatchStreamers { match_id: m.id.clone(), ..Default::default() };
        let hits = vec![name_hit("a", "manual"), name_hit("b", "linked"), name_hit("c", "clipped"), name_hit("d", "started"), name_hit("e", "gone")];
        merge_hits(&mut state, hits, &m, Some("me"), &five_sec());
        state.players[0].manual = true; // linked by hand in this match
        state.players[2].clips = 1; // clips saved
        state.players[3].done = vec!["r1".into()]; // a fight saved
        // The server reports none of them now; "b" is in the LinkStore.
        drop_unreported(&mut state, &[], &["b".into()]);
        let left: Vec<&str> = state.players.iter().map(|p| p.channel.login.as_str()).collect();
        assert_eq!(left, ["manual", "linked", "clipped", "started"]);
    }

    #[test]
    fn a_guessed_vod_shift_follows_the_match_clock() {
        use crate::matches::MatchRound;
        let two = vec![MatchRound { index: 0, winner: None, start_ms: Some(55_000) }, MatchRound { index: 1, winner: None, start_ms: Some(150_000) }];
        let m = MatchSummary { started_at: "2026-12-18T09:33:19Z".into(), rounds: two, ..Default::default() };
        assert_eq!(fallback_shift(&m), 115.0 + GUESS_STREAM_DELAY_S, "VALORANT's log didn't have it: the usual agent select");
        let start = crate::autoclip::started_ms(&m).unwrap();
        let logged = MatchSummary { clock_zero_ms: Some(start + 100_000), clock_source: Some("rounds".into()), ..m.clone() };
        assert_eq!(fallback_shift(&logged), 100.0 + GUESS_STREAM_DELAY_S, "this PC's log measured it");
        let guessed = MatchSummary { clock_zero_ms: Some(start + 60_000), clock_source: Some("guess".into()), ..m };
        assert_eq!(fallback_shift(&guessed), 115.0 + GUESS_STREAM_DELAY_S, "a saved guess isn't a measurement");
    }

    #[test]
    fn teammates_get_your_clutches_and_enemies_dont() {
        let p = |id: &str, team: &str| MatchPlayer { puuid: id.into(), name: id.into(), team: team.into(), ..Default::default() };
        let mut m = sample();
        m.players = vec![p("me", "Blue"), p("mate", "Blue"), p("e1", "Red"), p("e2", "Red")];
        m.rounds[0].winner = Some("Blue".into());
        m.kills = vec![kill(0, 20_000, "e1", "mate"), kill(0, 30_000, "me", "e1"), kill(0, 31_000, "me", "e2")];
        let s = Settings::default();
        let w = windows(&m, "me", "mate", &s);
        assert_eq!(w.len(), 1);
        assert_eq!((w[0].start, w[0].end, w[0].moment, w[0].label()), (15.0, 37.0, Moment::Clutch, "Your 1v2 clutch".to_string()));
        assert!(windows(&m, "me", "e1", &Settings { clip_killed_you: false, clip_you_killed: false, ..s.clone() }).is_empty(), "an enemy: only fights");
        assert!(windows(&m, "me", "mate", &Settings { clip_team_clutches: false, ..s.clone() }).is_empty());
        m.rounds[0].winner = Some("Red".into());
        assert!(windows(&m, "me", "mate", &s).is_empty(), "lost: won-only by default");
        assert_eq!(windows(&m, "me", "mate", &Settings { clutch_won_only: false, ..s.clone() }).len(), 1);
        m.rounds[0].winner = Some("Blue".into());
        assert!(windows(&m, "me", "mate", &Settings { clutch_sizes: vec!["1v3".into(), "1v4".into()], ..s }).is_empty(), "1v2 turned off");
    }
}
