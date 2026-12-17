//! Match data from the CrossPOV server.
//!
//! The app never talks to Riot or the game. While VALORANT is open it asks
//! the CrossPOV server for the user's latest match every 5 minutes, then
//! twice after the game closes (when the last match usually shows up). A
//! match id it hasn't seen means a match just ended; it's saved locally and
//! the UI is told. Few requests per player keeps the shared match-data limit
//! free for everyone.
//!
//! The shape mirrors `MatchSummary` in server/src/match.ts.

use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime},
};

use serde::{Deserialize, Serialize};

use crate::{
    procs,
    settings::Settings,
};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchPlayer {
    pub puuid: String,
    pub name: String,
    pub tag: String,
    pub team: String,
    pub agent: String,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchRound {
    pub index: u32,
    pub winner: Option<String>,
    pub start_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchKill {
    pub round: u32,
    pub at_ms: u64,
    pub in_round_ms: u64,
    pub killer: String,
    pub victim: String,
    pub weapon: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchTeam {
    pub id: String,
    pub won: bool,
    pub rounds_won: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchSummary {
    pub id: String,
    pub map: String,
    pub mode: String,
    pub region: String,
    pub started_at: String,
    pub length_ms: u64,
    pub teams: Vec<MatchTeam>,
    pub players: Vec<MatchPlayer>,
    pub rounds: Vec<MatchRound>,
    pub kills: Vec<MatchKill>,
    /// On this PC's clock (ms since 1970), when `kills[].at_ms` and
    /// `rounds[].start_ms` count from. Worked out here when the match is saved
    /// (see valolog.rs); the server doesn't send it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clock_zero_ms: Option<u64>,
    /// How `clock_zero_ms` was found: "rounds", "ingame" (VALORANT's log) or
    /// "guess". None: not looked for yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clock_source: Option<String>,
    /// `valolog::VERSION` when `clock_zero_ms` was worked out (0: before 0.10.10).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub clock_version: u32,
    /// What auto-clip did with this match, shown on it ("2 auto-clips saved",
    /// "No auto-clips: ..."). Set by the app after cutting; None: not yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_clip_note: Option<String>,
    /// How far this PC's clock was ahead of the server's (ms, negative:
    /// behind) when the match was fetched, if 3 s or more. `started_at` is
    /// the server's time; recordings are on the PC's clock.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pc_clock_ahead_ms: Option<i64>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// A clock worked out by 0.10.9 (version 1) whose log times are gone: its
/// constants put competitive matches 1.5 s late (see valolog.rs).
fn correct_old_clock(m: &mut MatchSummary) {
    if m.clock_version >= 1 || m.rounds.len() <= 1 {
        return;
    }
    let late = match m.clock_source.as_deref() {
        Some("rounds") if m.clock_version == 0 => 1_520, // 0.10.9 saved no version
        Some("ingame") if m.clock_version == 0 => 1_500,
        _ => return,
    };
    m.clock_zero_ms = m.clock_zero_ms.map(|z| z.saturating_sub(late));
}

#[derive(Deserialize)]
struct LatestResponse {
    #[serde(rename = "match")]
    match_: MatchSummary,
}

#[derive(Deserialize)]
struct ErrorResponse {
    error: String,
}

/// Status shown in the UI.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchesStatus {
    /// When we last asked the server (ms since 1970).
    pub last_check_ms: Option<u64>,
    pub error: Option<String>,
    /// False until the user has entered their Riot ID.
    pub configured: bool,
    /// The region your matches are really played on, when it isn't the one
    /// in Settings (the server found them there instead), e.g. "na".
    pub region_hint: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Splits "Name#TAG" into its parts.
pub fn split_riot_id(riot_id: &str) -> Option<(String, String)> {
    let (name, tag) = riot_id.trim().rsplit_once('#')?;
    let (name, tag) = (name.trim(), tag.trim());
    (!name.is_empty() && !tag.is_empty()).then(|| (name.to_string(), tag.to_string()))
}

/// Asks the server for the user's latest match.
pub fn fetch_latest(server: &str, region: &str, riot_id: &str) -> Result<MatchSummary, String> {
    let (name, tag) = split_riot_id(riot_id).ok_or("Enter your Riot ID as Name#TAG in Settings.")?;
    let body: LatestResponse = get_json(server, "/api/latest-match", &[("region", region), ("name", &name), ("tag", &tag)])?;
    Ok(body.match_)
}

/// A match in the server's light list of recent ones.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentMatch {
    pub id: String,
    #[serde(default)]
    pub map: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub started_at: String,
}

#[derive(Deserialize)]
struct RecentResponse {
    matches: Vec<RecentMatch>,
}

/// The user's last 10 matches (ids only, newest first).
pub fn fetch_recent(server: &str, region: &str, riot_id: &str) -> Result<Vec<RecentMatch>, String> {
    let (name, tag) = split_riot_id(riot_id).ok_or("Enter your Riot ID as Name#TAG in Settings.")?;
    let body: RecentResponse = get_json(server, "/api/recent-matches", &[("region", region), ("name", &name), ("tag", &tag)])?;
    Ok(body.matches)
}

/// One match, whole.
pub fn fetch_match(server: &str, region: &str, id: &str) -> Result<MatchSummary, String> {
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let body: LatestResponse = get_json(server, &format!("/api/match/{}/{safe}", region.to_lowercase()), &[])?;
    Ok(body.match_)
}

fn get_json<T: serde::de::DeserializeOwned>(server: &str, path: &str, query: &[(&str, &str)]) -> Result<T, String> {
    // Windows' own TLS and certificate store; if the PC's DNS can't find the
    // server, the address is looked up over HTTPS instead (net.rs).
    let agent = crate::net::agent(
        ureq::Agent::config_builder()
            .tls_config(crate::net::tls())
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            // The server uses this to turn away out-of-date versions.
            .user_agent(crate::USER_AGENT)
            .build(),
    );
    let url = format!("{}{path}", server.trim_end_matches('/'));
    let mut req = agent.get(&url);
    for (k, v) in query {
        req = req.query(*k, *v);
    }
    let mut res = req.call().map_err(|e| crate::net_error(&e.to_string()))?;
    if let Some(date) = res.headers().get("date").and_then(|d| d.to_str().ok()) {
        note_server_time(date);
    }
    let status = res.status().as_u16();
    if status == 200 {
        res.body_mut().read_json::<T>().map_err(|e| format!("Unexpected answer from the server: {e}"))
    } else {
        let msg = res
            .body_mut()
            .read_json::<ErrorResponse>()
            .map(|e| e.error)
            .unwrap_or_else(|_| format!("Server error ({status})"));
        Err(msg)
    }
}

/// The recent matches to fetch whole because they were never seen: the
/// server only gives the latest match, and one played right before it can
/// be missed (a failed check, a short match, the game closed early). Only
/// matches that started while the app was running (their recording may still
/// be there), oldest first, at most 3. `latest`: the newest match's start.
pub fn missed(recent: &[RecentMatch], known: &dyn Fn(&str) -> bool, latest_id: &str, since_ms: u64) -> Vec<RecentMatch> {
    let start = |r: &RecentMatch| time::OffsetDateTime::parse(&r.started_at, &time::format_description::well_known::Rfc3339).ok().map(|t| (t.unix_timestamp_nanos() / 1_000_000) as u64);
    let mut out: Vec<(u64, RecentMatch)> = recent
        .iter()
        .filter(|r| r.id != latest_id && !known(&r.id) && !is_skipped_mode(&r.mode) && !r.map.to_lowercase().contains("skirmish"))
        .filter_map(|r| Some((start(r)?, r.clone())))
        .filter(|(at, _)| *at >= since_ms)
        .collect();
    out.sort_by_key(|(at, _)| *at);
    out.into_iter().rev().take(3).rev().map(|(_, r)| r).collect()
}

/// How far this PC's clock is ahead of the server's, by the last answer's
/// Date header (whole seconds, so only 3 s or more counts).
static CLOCK_AHEAD: std::sync::Mutex<Option<i64>> = std::sync::Mutex::new(None);

fn note_server_time(date: &str) {
    let Ok(t) = time::OffsetDateTime::parse(date, &time::format_description::well_known::Rfc2822) else { return };
    let server = (t.unix_timestamp_nanos() / 1_000_000) as i64 + 500; // the middle of its second
    let ahead = now_ms() as i64 - server;
    let mut last = CLOCK_AHEAD.lock().unwrap_or_else(|e| e.into_inner());
    if ahead.abs() >= 30_000 && last.is_none_or(|l| (l - ahead).abs() > 10_000) {
        crate::trail(&format!("match check: this PC's clock is {:.0} s {} the server's; auto-clips allow for it", (ahead.abs() as f64) / 1000.0, if ahead > 0 { "ahead of" } else { "behind" }));
    }
    *last = Some(ahead);
}

/// `CLOCK_AHEAD` when it's big enough to matter.
pub fn pc_clock_ahead() -> Option<i64> {
    CLOCK_AHEAD.lock().unwrap_or_else(|e| e.into_inner()).filter(|a| a.abs() >= 3_000)
}

/// When this app started (ms since 1970).
fn app_started_ms() -> u64 {
    static AT: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *AT.get_or_init(now_ms)
}

/// Deathmatch, Team Deathmatch ("hurm") and Skirmish: not checked for. They
/// aren't real matches to clip, so they are never saved, listed or clipped.
pub fn is_skipped_mode(mode: &str) -> bool {
    let m = mode.trim().to_lowercase();
    m.contains("deathmatch") || m == "hurm" || m.contains("skirmish")
}

/// Whether a match is one of those. Skirmish is also played as a "Custom Game"
/// on its own maps ("Skirmish A", ...), so the map name counts too.
pub fn is_skipped(m: &MatchSummary) -> bool {
    is_skipped_mode(&m.mode) || m.map.to_lowercase().contains("skirmish")
}

/// Whether two Riot IDs are the same account as typed ("Name#TAG", any case, spaces around ignored).
pub fn same_riot_id(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

/// Matches saved on disk, one JSON file each.
#[derive(Clone)]
pub struct MatchStore {
    dir: PathBuf,
}

const KEEP: usize = 50;

impl MatchStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path(&self, id: &str) -> PathBuf {
        // Ids come from the server; keep only safe characters for the file name.
        let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        self.dir.join(format!("{safe}.json"))
    }

    /// VALORANT's log times kept for working out match clocks (valolog.rs).
    fn timeline_path(&self) -> PathBuf {
        self.dir.join("valorant-times.dat")
    }

    /// Keeps what VALORANT's log says about recent matches (run while playing).
    pub fn keep_timeline(&self) {
        crate::valolog::harvest(&self.timeline_path(), crate::valolog::KEEP_EVERY_MS);
    }

    /// Works out where `m`'s clock starts on this PC's clock (`clock_zero_ms`).
    /// Without VALORANT's log, a start found earlier is kept, else guessed.
    pub fn measure_clock(&self, m: &mut MatchSummary) {
        let times = crate::valolog::harvest(&self.timeline_path(), crate::valolog::REREAD_MS);
        if let Some((zero, how)) = crate::valolog::match_zero(m, &times) {
            m.clock_zero_ms = Some(zero);
            m.clock_source = Some(how.label().into());
        } else {
            correct_old_clock(m);
            m.clock_source = Some(m.clock_source.clone().filter(|s| s != "guess").unwrap_or_else(|| "guess".into()));
            m.clock_zero_ms = m.clock_zero_ms.or_else(|| crate::autoclip::guess_zero(m));
        }
        m.clock_version = crate::valolog::VERSION;
    }

    pub fn has(&self, id: &str) -> bool {
        self.path(id).is_file()
    }

    pub fn save(&self, m: &MatchSummary) -> Result<(), String> {
        fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let json = serde_json::to_vec(m).map_err(|e| e.to_string())?;
        fs::write(self.path(&m.id), json).map_err(|e| e.to_string())?;
        self.prune();
        Ok(())
    }

    /// Newest first. Deathmatches and skirmishes saved by older versions are left out.
    pub fn list(&self) -> Vec<MatchSummary> {
        let mut out = self.list_all();
        out.retain(|m| !is_skipped(m));
        out
    }

    fn list_all(&self) -> Vec<MatchSummary> {
        let Ok(entries) = fs::read_dir(&self.dir) else { return Vec::new() };
        let mut out: Vec<MatchSummary> = entries
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| fs::read(e.path()).ok())
            .filter_map(|b| serde_json::from_slice(&b).ok())
            .collect();
        out.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        out
    }

    /// Forgets every saved match (and the streamer results stored beside them).
    pub fn clear(&self) {
        let Ok(entries) = fs::read_dir(&self.dir) else { return };
        for e in entries.flatten() {
            if e.path().extension().is_some_and(|x| x == "json") {
                let _ = fs::remove_file(e.path());
            }
        }
    }

    fn prune(&self) {
        for old in self.list().into_iter().skip(KEEP) {
            let _ = fs::remove_file(self.path(&old.id));
        }
        // Deathmatches and skirmishes saved by older versions go too.
        for old in self.list_all().into_iter().filter(|m| is_skipped(m)) {
            let _ = fs::remove_file(self.path(&old.id));
        }
    }
}

/// How often to ask while the game is open.
const IN_GAME_EVERY: Duration = Duration::from_secs(5 * 60);
/// After the game closes: one check soon, then a few more as match data can
/// lag (seen: over 5 minutes; the recording is kept 90 minutes).
const AFTER_CLOSE: [Duration; 4] = [Duration::from_secs(30), Duration::from_secs(5 * 60), Duration::from_secs(15 * 60), Duration::from_secs(30 * 60)];
const TICK: Duration = Duration::from_secs(15);

/// Whether to ask the server now. `failures` in a row stretch the wait (up to 4x),
/// so a busy server isn't hammered by every app at once.
fn check_due(game_running: bool, since_check: Option<Duration>, since_close: Option<Duration>, close_checks_done: usize, failures: u32) -> bool {
    let backoff = 1u32 << failures.min(2);
    if game_running {
        return since_check.is_none_or(|d| d >= IN_GAME_EVERY * backoff);
    }
    match (since_close, AFTER_CLOSE.get(close_checks_done)) {
        (Some(c), Some(&wait)) => c >= wait * backoff,
        _ => false,
    }
}

pub type MatchListener = Box<dyn Fn(MatchEvent) + Send + Sync>;

pub enum MatchEvent {
    Found(MatchSummary),
    /// The latest match is one that's never clipped (its recording can go).
    Skipped(MatchSummary),
    Status(MatchesStatus),
}

#[derive(Clone)]
pub struct MatchWatcher {
    store: MatchStore,
    settings: Arc<Mutex<Settings>>,
    status: Arc<Mutex<MatchesStatus>>,
    listener: Arc<MatchListener>,
}

impl MatchWatcher {
    pub fn new(store: MatchStore, settings: Settings, listener: MatchListener) -> Self {
        app_started_ms();
        let configured = split_riot_id(&settings.riot_id).is_some();
        Self {
            store,
            settings: Arc::new(Mutex::new(settings)),
            status: Arc::new(Mutex::new(MatchesStatus { configured, ..MatchesStatus::default() })),
            listener: Arc::new(listener),
        }
    }

    pub fn update_settings(&self, s: Settings) {
        let configured = split_riot_id(&s.riot_id).is_some();
        let region = s.region.clone();
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = s;
        let status = {
            let mut st = self.status.lock().unwrap_or_else(|e| e.into_inner());
            st.configured = configured;
            if st.region_hint.as_deref() == Some(region.as_str()) {
                st.region_hint = None; // You switched to it.
            }
            st.clone()
        };
        (self.listener)(MatchEvent::Status(status));
    }

    /// A different Riot account: its matches aren't yours, so start the history afresh.
    pub fn clear_history(&self) {
        self.store.clear();
        let status = {
            let mut st = self.status.lock().unwrap_or_else(|e| e.into_inner());
            st.last_check_ms = None;
            st.error = None;
            st.clone()
        };
        (self.listener)(MatchEvent::Status(status));
    }

    pub fn status(&self) -> MatchesStatus {
        self.status.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Matches saved by older versions get their clock's start once, here.
    pub fn list(&self) -> Vec<MatchSummary> {
        let mut all = self.store.list();
        for m in all.iter_mut().filter(|m| m.clock_source.is_none() || m.clock_version < crate::valolog::VERSION) {
            self.store.measure_clock(m);
            let _ = self.store.save(m);
        }
        all
    }

    /// Asks the server now. Returns the latest match (new or already known),
    /// or None when it's a deathmatch or skirmish, which are skipped.
    pub fn check_now(&self) -> Result<Option<MatchSummary>, String> {
        let s = self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let result = fetch_latest(&s.server_url, &s.region, &s.riot_id);
        let status = {
            let mut st = self.status.lock().unwrap_or_else(|e| e.into_inner());
            st.last_check_ms = Some(now_ms());
            st.error = result.as_ref().err().cloned();
            st.configured = split_riot_id(&s.riot_id).is_some();
            if let Ok(m) = &result {
                let r = m.region.to_lowercase();
                st.region_hint = (!r.is_empty() && r != s.region && crate::settings::REGIONS.contains(&r.as_str())).then_some(r);
            }
            st.clone()
        };
        (self.listener)(MatchEvent::Status(status));
        let mut m = result?;
        if is_skipped(&m) {
            (self.listener)(MatchEvent::Skipped(m));
            return Ok(None);
        }
        if !self.store.has(&m.id) {
            // Any match before it that was never seen goes first.
            self.catch_up(&s, &m);
            m.pc_clock_ahead_ms = pc_clock_ahead();
            self.store.measure_clock(&mut m);
            self.store.save(&m)?;
            (self.listener)(MatchEvent::Found(m.clone()));
        }
        Ok(Some(m))
    }

    /// Fetches and hands on the matches played since the app started that
    /// were never seen (see `missed`).
    fn catch_up(&self, s: &Settings, latest: &MatchSummary) {
        let region = if latest.region.is_empty() { s.region.clone() } else { latest.region.to_lowercase() };
        let recent = match fetch_recent(&s.server_url, &region, &s.riot_id) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("match check: recent matches: {e}");
                return;
            }
        };
        // A few minutes' slack: a match found just as the app started.
        let since = app_started_ms().saturating_sub(10 * 60_000);
        for r in missed(&recent, &|id| self.store.has(id), &latest.id, since) {
            match fetch_match(&s.server_url, &region, &r.id) {
                Ok(mut m) if !is_skipped(&m) => {
                    crate::trail(&format!("match check: found a match that was missed: {} on {} ({})", m.mode, m.map, m.id));
                    m.pc_clock_ahead_ms = pc_clock_ahead();
                    self.store.measure_clock(&mut m);
                    if self.store.save(&m).is_ok() {
                        (self.listener)(MatchEvent::Found(m));
                    }
                }
                Ok(_) => {}
                Err(e) => crate::trail(&format!("match check: couldn't fetch missed match {}: {e}", r.id)),
            }
        }
    }

    pub fn spawn(&self) {
        let me = self.clone();
        thread::Builder::new()
            .name("match-watcher".into())
            .spawn(move || crate::keep_running(|| me.run()))
            .expect("spawn match watcher");
    }

    fn run(&self) {
        let mut was_running = false;
        let mut closed_at: Option<Instant> = None;
        let mut close_checks = 0usize;
        let mut last_check: Option<Instant> = None;
        let mut failures = 0u32;
        loop {
            let running = procs::game_running();
            if running {
                // Its log is rewritten each time VALORANT starts: keep the times now.
                self.store.keep_timeline();
                closed_at = None;
            } else if was_running {
                closed_at = Some(Instant::now());
                close_checks = 0;
                failures = 0;
            }
            was_running = running;
            let configured = split_riot_id(&self.settings.lock().unwrap_or_else(|e| e.into_inner()).riot_id).is_some();
            let since_check = last_check.map(|t| t.elapsed());
            let since_close = closed_at.map(|t| t.elapsed());
            if configured && check_due(running, since_check, since_close, close_checks, failures) {
                last_check = Some(Instant::now());
                if !running {
                    close_checks += 1;
                }
                match self.check_now() {
                    Ok(_) => failures = 0,
                    Err(e) => {
                        failures += 1;
                        eprintln!("match check: {e}");
                    }
                }
            }
            thread::sleep(TICK);
        }
    }
}

/// The user's own player entry in a match. Used by streamer detection (step 4).
pub fn find_me<'a>(m: &'a MatchSummary, riot_id: &str) -> Option<&'a MatchPlayer> {
    let (name, tag) = split_riot_id(riot_id)?;
    // Riot names can have accents and other non-English letters: compare them case-blind too.
    let (name, tag) = (name.to_lowercase(), tag.to_lowercase());
    m.players.iter().find(|p| p.name.to_lowercase() == name && p.tag.to_lowercase() == tag)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catches_up_on_matches_played_since_the_app_started() {
        let r = |id: &str, mode: &str, at: &str| RecentMatch { id: id.into(), map: "Bind".into(), mode: mode.into(), started_at: at.into() };
        let recent = vec![
            r("latest", "Competitive", "2026-12-17T07:00:00Z"),
            r("dm", "Deathmatch", "2026-12-17T06:50:00Z"),
            r("missed", "Swiftplay", "2026-12-17T06:30:00Z"),
            r("known", "Competitive", "2026-12-17T06:00:00Z"),
            r("before-app", "Competitive", "2026-12-17T04:00:00Z"),
        ];
        let since = 1_797_483_600_000; // 2026-12-17T05:00:00Z
        let got = missed(&recent, &|id| id == "known", "latest", since);
        assert_eq!(got.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["missed"]);
    }

    #[test]
    fn asks_every_5_minutes_in_game_then_a_few_times_after() {
        let m = |x: u64| Some(Duration::from_secs(x * 60));
        let s = |x: u64| Some(Duration::from_secs(x));
        assert!(check_due(true, None, None, 0, 0), "first check right away");
        assert!(!check_due(true, m(4), None, 0, 0));
        assert!(check_due(true, m(5), None, 0, 0));
        assert!(!check_due(false, m(1), s(10), 0, 0), "not the instant it closes");
        assert!(check_due(false, m(1), s(30), 0, 0), "30 s after closing");
        assert!(!check_due(false, m(1), m(3), 1, 0));
        assert!(check_due(false, m(5), m(5), 1, 0), "once more after 5 min");
        assert!(check_due(false, m(10), m(15), 2, 0), "15 min after closing");
        assert!(check_due(false, m(15), m(30), 3, 0), "30 min after closing");
        assert!(!check_due(false, m(60), m(60), 4, 0), "then stops");
        assert!(!check_due(false, None, None, 0, 0), "game never ran: never asks");
        assert!(!check_due(true, m(5), None, 0, 1), "a failure doubles the wait");
        assert!(check_due(true, m(20), None, 0, 9), "at most 4x");
    }

    const SAMPLE: &str = r#"{"match":{"id":"0b6d5e1f-1a2b-4c3d-8e9f-0123456789ab","map":"Ascent","mode":"Competitive","region":"eu",
      "startedAt":"2026-11-24T19:00:00.000Z","lengthMs":2100000,
      "teams":[{"id":"Blue","won":true,"roundsWon":13}],
      "players":[{"puuid":"me","name":"Me","tag":"EUW","team":"Blue","agent":"Jett","kills":20,"deaths":12,"assists":4}],
      "rounds":[{"index":0,"winner":"Blue","startMs":5000},{"index":2,"winner":null,"startMs":null}],
      "kills":[{"round":0,"atMs":30000,"inRoundMs":25000,"killer":"me","victim":"st","weapon":null}]}}"#;

    #[test]
    fn reads_the_servers_format() {
        let r: LatestResponse = serde_json::from_str(SAMPLE).unwrap();
        assert_eq!(r.match_.map, "Ascent");
        assert_eq!(r.match_.kills[0].at_ms, 30_000);
        assert_eq!(r.match_.rounds[1].start_ms, None);
        assert_eq!(find_me(&r.match_, "me#euw").map(|p| p.agent.as_str()), Some("Jett"));
    }

    /// Talks to a real CrossPOV server when CROSSPOV_TEST_SERVER is set
    /// (e.g. `wrangler dev` on localhost). A made-up Riot ID must come back
    /// as the server's clear "not found" message.
    #[test]
    fn live_server_reports_unknown_riot_id() {
        let Ok(server) = std::env::var("CROSSPOV_TEST_SERVER") else { return };
        let err = fetch_latest(&server, "eu", "zzqqxxnotreal#Q9Z8").unwrap_err();
        assert!(err.contains("No matches found"), "{err}");
        let err = fetch_latest(&server, "mars", "a#b").unwrap_err();
        assert!(err.contains("Region"), "{err}");
    }

    #[test]
    fn deathmatches_and_skirmishes_are_skipped() {
        for mode in ["Deathmatch", "Team Deathmatch", "deathmatch", "hurm", "Skirmish", "skirmish"] {
            assert!(is_skipped_mode(mode), "{mode}");
        }
        for mode in ["Competitive", "Unrated", "Swiftplay", "Spike Rush", "Premier", ""] {
            assert!(!is_skipped_mode(mode), "{mode}");
        }
    }

    #[test]
    fn splits_riot_ids() {
        assert_eq!(split_riot_id(" Some Player #EUW "), Some(("Some Player".into(), "EUW".into())));
        assert_eq!(split_riot_id("a#b#c"), Some(("a#b".into(), "c".into())));
        assert_eq!(split_riot_id("nohash"), None);
        assert_eq!(split_riot_id("#EUW"), None);
    }

    #[test]
    fn a_clock_from_0_10_9_is_corrected_without_its_log() {
        let mut m = MatchSummary { rounds: vec![MatchRound::default(), MatchRound::default()], clock_zero_ms: Some(10_000), clock_source: Some("rounds".into()), ..Default::default() };
        correct_old_clock(&mut m);
        assert_eq!(m.clock_zero_ms, Some(8_480), "1.52 s earlier");
        m.clock_version = 2;
        correct_old_clock(&mut m);
        assert_eq!(m.clock_zero_ms, Some(8_480), "only once");
        let mut dm = MatchSummary { rounds: vec![MatchRound::default()], clock_zero_ms: Some(10_000), clock_source: Some("ingame".into()), ..Default::default() };
        correct_old_clock(&mut dm);
        assert_eq!(dm.clock_zero_ms, Some(10_000), "deathmatch was right");
    }

    #[test]
    fn store_saves_lists_and_sanitises_ids() {
        let dir = std::env::temp_dir().join(format!("crosspov-matches-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = MatchStore::new(dir.clone());
        let mut m = serde_json::from_str::<LatestResponse>(SAMPLE).unwrap().match_;
        store.save(&m).unwrap();
        m.id = "../../evil".into();
        m.started_at = "2026-11-25T00:00:00Z".into();
        store.save(&m).unwrap();
        assert!(dir.join("evil.json").is_file(), "path characters are stripped");
        let list = store.list();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].started_at, "2026-11-25T00:00:00Z", "newest first");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn saved_skirmishes_are_hidden_and_pruned() {
        let dir = std::env::temp_dir().join(format!("crosspov-skirmish-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = MatchStore::new(dir.clone());
        let mut m = serde_json::from_str::<LatestResponse>(SAMPLE).unwrap().match_;
        m.id = "old-skirmish".into();
        m.mode = "Skirmish".into();
        // As an older version saved it, without going through save().
        fs::create_dir_all(&dir).unwrap();
        fs::write(store.path(&m.id), serde_json::to_vec(&m).unwrap()).unwrap();
        assert!(store.list().is_empty(), "hidden from the list");
        m.id = "real".into();
        m.mode = "Competitive".into();
        store.save(&m).unwrap();
        assert_eq!(store.list().len(), 1);
        assert!(!dir.join("old-skirmish.json").exists(), "removed on the next save");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn skirmish_as_a_custom_game_is_skipped() {
        // How VALORANT reports Skirmish: a "Custom Game" on a "Skirmish A/B/C" map.
        let mut m = serde_json::from_str::<LatestResponse>(SAMPLE).unwrap().match_;
        m.mode = "Custom Game".into();
        m.map = "Skirmish A".into();
        assert!(is_skipped(&m));
        m.map = "Ascent".into();
        assert!(!is_skipped(&m), "other custom games are still clipped");
        m.mode = "Competitive".into();
        assert!(!is_skipped(&m));
    }

    #[test]
    fn clear_forgets_matches_and_their_streamers() {
        let dir = std::env::temp_dir().join(format!("crosspov-matches-clear-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = MatchStore::new(dir.clone());
        let m = serde_json::from_str::<LatestResponse>(SAMPLE).unwrap().match_;
        store.save(&m).unwrap();
        fs::write(dir.join(format!("{}.streamers.json", m.id)), b"{}").unwrap();
        fs::write(dir.join("keep.txt"), b"not ours").unwrap();
        store.clear();
        assert!(store.list().is_empty());
        assert!(!dir.join(format!("{}.streamers.json", m.id)).exists());
        assert!(dir.join("keep.txt").exists(), "only match files are removed");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn same_riot_id_ignores_case_and_spaces() {
        assert!(same_riot_id(" Player#EUW ", "player#euw"));
        assert!(!same_riot_id("Player#EUW", "Player#NA1"));
    }
}
