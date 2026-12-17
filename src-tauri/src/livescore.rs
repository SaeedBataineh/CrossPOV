//! The score of the match being played, sent to the server as it changes, so
//! streamers who save no VODs can be recorded from mid-match on.
//!
//! VALORANT's log only says a round ended, not who won it. The Riot Client's
//! own local API (the one its friends list uses, on 127.0.0.1 with the
//! password in its lockfile) has the player's presence, and that carries the
//! match score ("partyOwnerMatchScoreAllyTeam" / "...EnemyTeam"). Only when
//! each round was decided and by which side goes to the server: no names,
//! ids or anything else from the presence.
//!
//! The server's scanner compares that with the scoreboards it reads off every
//! live VALORANT stream. A stream that shows this score at these times, and
//! isn't saving a VOD, gets recorded, so its rounds from then on can be
//! clipped after the match.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::Value;

use crate::settings::Settings;

/// Rounds decided before the first send: fewer can't single out a stream.
const MIN_DECIDED: usize = 3;
/// How often the score is read during a match, and the client looked for otherwise.
const POLL: Duration = Duration::from_secs(5);
const IDLE: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Score {
    pub in_game: bool,
    pub ally: u32,
    pub enemy: u32,
}

/// The Riot Client's lockfile: "name:pid:port:password:protocol" -> (port, password).
pub fn parse_lockfile(text: &str) -> Option<(u16, String)> {
    let parts: Vec<&str> = text.trim().split(':').collect();
    if parts.len() < 5 {
        return None;
    }
    Some((parts[2].parse().ok()?, parts[3].to_string()))
}

fn lockfile_path() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Riot Games").join("Riot Client").join("Config").join("lockfile"))
}

/// Standard base64 (with or without padding); None if it isn't.
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes().filter(|c| !c.is_ascii_whitespace()) {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// The first value under `key` anywhere in `v` (the presence has moved its
/// fields into nested objects before; this finds them either way).
fn find<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    match v {
        Value::Object(m) => m.get(key).or_else(|| m.values().find_map(|x| find(x, key))),
        Value::Array(a) => a.iter().find_map(|x| find(x, key)),
        _ => None,
    }
}

fn as_u32(v: &Value) -> Option<u32> {
    v.as_u64().or_else(|| v.as_str()?.parse().ok()).and_then(|n| u32::try_from(n).ok())
}

/// This player's VALORANT score from the client's presences
/// (`/chat/v4/presences`), or None if it isn't there.
pub fn own_score(presences: &Value, puuid: &str) -> Option<Score> {
    let me = presences.get("presences")?.as_array()?.iter().find(|p| {
        p.get("puuid").and_then(Value::as_str) == Some(puuid) && p.get("product").and_then(Value::as_str).is_none_or(|x| x == "valorant")
    })?;
    let private = base64_decode(me.get("private")?.as_str()?)?;
    let private: Value = serde_json::from_slice(&private).ok()?;
    let state = find(&private, "sessionLoopState").and_then(Value::as_str).unwrap_or("");
    Some(Score {
        in_game: state.eq_ignore_ascii_case("INGAME"),
        ally: find(&private, "partyOwnerMatchScoreAllyTeam").and_then(as_u32)?,
        enemy: find(&private, "partyOwnerMatchScoreEnemyTeam").and_then(as_u32)?,
    })
}

/// Follows the score through a match: when each round was decided, and by whom.
#[derive(Debug, Default)]
pub struct Tracker {
    /// When the match started (ms, PC clock); None between matches or when
    /// the app came in mid-match (round times unknown: nothing is sent).
    started: Option<u64>,
    late: bool,
    last: (u32, u32),
    /// (ms into the match, won by the player's side).
    decided: Vec<(u64, bool)>,
    sent: usize,
}

impl Tracker {
    /// Takes the score read now. True when there's something new to send.
    pub fn update(&mut self, score: Option<Score>, now_ms: u64) -> bool {
        let Some(s) = score.filter(|s| s.in_game) else {
            *self = Self::default();
            return false;
        };
        let total = s.ally + s.enemy;
        let before = self.last.0 + self.last.1;
        if (self.started.is_none() && !self.late) || total < before {
            // A new match: only followed from 0-0, so every round's time is known.
            *self = Self::default();
            if total == 0 {
                self.started = Some(now_ms);
            } else {
                self.late = true;
            }
            self.last = (s.ally, s.enemy);
            return false;
        }
        let Some(start) = self.started else {
            self.last = (s.ally, s.enemy);
            return false;
        };
        let at = now_ms.saturating_sub(start);
        // Normally one round at a time; a missed read can make it two.
        for _ in self.last.0..s.ally.min(self.last.0 + 4) {
            self.decided.push((at, true));
        }
        for _ in self.last.1..s.enemy.min(self.last.1 + 4) {
            self.decided.push((at, false));
        }
        self.last = (s.ally, s.enemy);
        self.decided.len() >= MIN_DECIDED && self.decided.len() > self.sent
    }

    /// The query for the server's /api/live, on the server's clock.
    pub fn query(&mut self, pc_clock_ahead_ms: i64) -> Option<String> {
        let start = self.started? as i64 - pc_clock_ahead_ms;
        self.sent = self.decided.len();
        let d: Vec<String> = self.decided.iter().map(|(at, ally)| format!("{at}{}", if *ally { 'a' } else { 'e' })).collect();
        Some(format!("start={start}&d={}", d.join(",")))
    }

    pub fn decided(&self) -> usize {
        self.decided.len()
    }
}

/// The Riot Client's local API, if it's running.
struct Client {
    port: u16,
    auth: String,
    agent: ureq::Agent,
}

impl Client {
    fn open() -> Option<Client> {
        let (port, password) = parse_lockfile(&std::fs::read_to_string(lockfile_path()?).ok()?)?;
        let auth = format!("Basic {}", base64_encode(format!("riot:{password}").as_bytes()));
        // Its certificate is the client's own, made on this PC: nothing to check it against.
        // Only ever 127.0.0.1, so nothing leaves the PC.
        let tls = ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).disable_verification(true).build();
        let agent = ureq::Agent::config_builder().tls_config(tls).timeout_global(Some(Duration::from_secs(5))).build().new_agent();
        Some(Client { port, auth, agent })
    }

    fn get(&self, path: &str) -> Option<Value> {
        let url = format!("https://127.0.0.1:{}{path}", self.port);
        self.agent.get(&url).header("Authorization", &self.auth).call().ok()?.body_mut().read_json().ok()
    }

    fn score(&self, puuid: &mut Option<String>) -> Option<Score> {
        if puuid.is_none() {
            *puuid = self.get("/chat/v1/session")?.get("puuid")?.as_str().map(str::to_string);
        }
        own_score(&self.get("/chat/v4/presences")?, puuid.as_deref()?)
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Runs for the app's life: while VALORANT is in a match, sends its score as it changes.
pub fn spawn(settings: Arc<Mutex<Settings>>) {
    thread::Builder::new()
        .name("live-score".into())
        .spawn(move || crate::keep_running(|| run(&settings)))
        .expect("spawn live score");
}

fn run(settings: &Mutex<Settings>) {
    let mut tracker = Tracker::default();
    let mut puuid: Option<String> = None;
    let mut client: Option<Client> = None;
    let mut said_missing = false;
    loop {
        let s = settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if !s.streamer_auto || !crate::procs::game_running() {
            tracker = Tracker::default();
            client = None;
            puuid = None;
            thread::sleep(IDLE);
            continue;
        }
        if client.is_none() {
            client = Client::open();
        }
        let score = client.as_ref().and_then(|c| c.score(&mut puuid));
        if score.is_none() {
            client = None; // the client restarts with a new port and password
            if !said_missing {
                crate::trail("live score: couldn't read the match score from the Riot Client");
                said_missing = true;
            }
        }
        if tracker.update(score, now_ms()) {
            if let Some(q) = tracker.query(crate::matches::pc_clock_ahead().unwrap_or(0)) {
                send(&s.server_url, &q, tracker.decided());
            }
        }
        thread::sleep(POLL);
    }
}

fn send(server: &str, query: &str, decided: usize) {
    let url = format!("{}/api/live?{query}", server.trim_end_matches('/'));
    let agent = crate::net::agent(
        ureq::Agent::config_builder()
            .tls_config(crate::net::tls())
            .timeout_global(Some(Duration::from_secs(10)))
            .http_status_as_error(false)
            .user_agent(crate::USER_AGENT)
            .build(),
    );
    match agent.get(&url).call() {
        Ok(mut r) => {
            let status = r.body_mut().read_json::<Value>().ok().and_then(|v| v.get("status").and_then(Value::as_str).map(str::to_string));
            if decided == MIN_DECIDED || status.as_deref() != Some("queued") {
                crate::trail(&format!("live score: {decided} rounds sent, {}", status.unwrap_or_else(|| "no answer".into())));
            }
        }
        Err(e) => crate::trail(&format!("live score: couldn't reach the server ({e})")),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn presences(private: &Value, puuid: &str) -> Value {
        json!({"presences": [
            {"puuid": "friend", "product": "valorant", "private": base64_encode(br#"{"sessionLoopState":"INGAME","partyOwnerMatchScoreAllyTeam":9,"partyOwnerMatchScoreEnemyTeam":9}"#)},
            {"puuid": puuid, "product": "valorant", "private": base64_encode(private.to_string().as_bytes())},
        ]})
    }

    #[test]
    fn reads_the_lockfile() {
        assert_eq!(parse_lockfile("Riot Client:1234:51234:s3cret:https\n"), Some((51234, "s3cret".into())));
        assert_eq!(parse_lockfile("nonsense"), None);
    }

    #[test]
    fn base64_both_ways() {
        for s in ["", "a", "ab", "abc", "riot:pa55word", "{\"x\":1}"] {
            assert_eq!(base64_decode(&base64_encode(s.as_bytes())).unwrap(), s.as_bytes());
        }
        assert_eq!(base64_encode(b"riot:x"), "cmlvdDp4");
    }

    #[test]
    fn finds_the_players_own_score_flat_or_nested() {
        let flat = json!({"sessionLoopState": "INGAME", "partyOwnerMatchScoreAllyTeam": 5, "partyOwnerMatchScoreEnemyTeam": 3, "matchMap": "/Game/Maps/Ascent/Ascent"});
        assert_eq!(own_score(&presences(&flat, "me"), "me"), Some(Score { in_game: true, ally: 5, enemy: 3 }));
        let nested = json!({"matchPresenceData": {"sessionLoopState": "INGAME"}, "partyPresenceData": {"partyOwnerMatchScoreAllyTeam": 2, "partyOwnerMatchScoreEnemyTeam": 7}});
        assert_eq!(own_score(&presences(&nested, "me"), "me"), Some(Score { in_game: true, ally: 2, enemy: 7 }));
        let menus = json!({"sessionLoopState": "MENUS", "partyOwnerMatchScoreAllyTeam": 0, "partyOwnerMatchScoreEnemyTeam": 0});
        assert_eq!(own_score(&presences(&menus, "me"), "me").map(|s| s.in_game), Some(false));
        assert_eq!(own_score(&presences(&flat, "me"), "someone else"), None);
    }

    fn sc(ally: u32, enemy: u32) -> Option<Score> {
        Some(Score { in_game: true, ally, enemy })
    }

    #[test]
    fn sends_each_decided_round_from_the_third_on() {
        let mut t = Tracker::default();
        let start = 1_797_500_000_000;
        assert!(!t.update(sc(0, 0), start));
        assert!(!t.update(sc(1, 0), start + 100_000));
        assert!(!t.update(sc(1, 1), start + 200_000));
        assert!(!t.update(sc(1, 1), start + 205_000), "no change");
        assert!(t.update(sc(2, 1), start + 300_000));
        assert_eq!(t.query(2_000).unwrap(), format!("start={}&d=100000a,200000e,300000a", start - 2_000));
        assert!(!t.update(sc(2, 1), start + 305_000), "already sent");
        assert!(t.update(sc(2, 2), start + 400_000));
        // Back in the menus: forgotten.
        assert!(!t.update(Some(Score { in_game: false, ally: 0, enemy: 0 }), start + 500_000));
        assert_eq!(t.decided(), 0);
    }

    #[test]
    fn a_match_joined_midway_is_not_sent() {
        let mut t = Tracker::default();
        assert!(!t.update(sc(4, 2), 1_000));
        for (i, s) in [sc(5, 2), sc(5, 3), sc(6, 3), sc(7, 3)].into_iter().enumerate() {
            assert!(!t.update(s, 2_000 + i as u64 * 100_000));
        }
        assert!(t.query(0).is_none());
    }

    #[test]
    fn the_next_match_starts_over() {
        let mut t = Tracker::default();
        t.update(sc(0, 0), 0);
        for (i, s) in [sc(1, 0), sc(2, 0), sc(3, 0)].into_iter().enumerate() {
            t.update(s, (i as u64 + 1) * 100_000);
        }
        // Straight into another match without the menus in between.
        assert!(!t.update(sc(0, 0), 900_000));
        assert_eq!(t.decided(), 0);
        t.update(sc(0, 1), 1_000_000);
        assert_eq!(t.decided(), 1);
    }
}
