//! Your clutches in a VALORANT match, from its kill feed: rounds where you
//! were the last one alive on your team against 2 or more (a 1vX), or one of
//! two alive against 4 or 5. Dying while a teammate is still up makes it their
//! clutch, not yours. And you have to actually clutch it: every enemy left when
//! it started dies, and you kill most of them. Autoclip cuts them from your
//! recording, and the streamer worker cuts the same moments from streaming
//! teammates' VODs.

use std::collections::{HashMap, HashSet};

use crate::matches::MatchSummary;

/// Seconds of the clip before the clutch starts (the kill that left you in it).
pub const BEFORE_MS: u64 = 5_000;
/// Seconds after the round's last kill (the kill feed has no plants or defuses).
pub const AFTER_MS: u64 = 6_000;

/// One clutch. Times are match-clock ms, like the kill feed's `at_ms`.
#[derive(Debug, Clone, PartialEq)]
pub struct Clutch {
    /// The round, 0 = first (the kill feed's numbering).
    pub round: u32,
    /// Your team alive when it started: 1 or 2.
    pub allies: u32,
    /// Enemies alive when it started.
    pub enemies: u32,
    /// Whether your team won the round, when the match data says.
    pub won: Option<bool>,
    /// Your kills in the round.
    pub kills: u32,
    /// Clip from here (`BEFORE_MS` before the clutch starts)...
    pub start_ms: u64,
    /// ...to here (`AFTER_MS` after the round's last kill, but not into the next round).
    pub end_ms: u64,
}

impl Clutch {
    /// "1v3", "2v5".
    pub fn label(&self) -> String {
        format!("{}v{}", self.allies, self.enemies)
    }
}

/// Your clutches in `m`. `won_only`: leave out rounds your team didn't win
/// (or whose winner the data doesn't have).
pub fn clutches(m: &MatchSummary, me: &str, won_only: bool) -> Vec<Clutch> {
    // Only team modes with rounds (not deathmatch, which has one "round").
    if m.rounds.len() <= 1 {
        return Vec::new();
    }
    let team_of: HashMap<&str, &str> = m.players.iter().map(|p| (p.puuid.as_str(), p.team.as_str())).collect();
    let Some(&my_team) = team_of.get(me) else { return Vec::new() };
    let size = |mine: bool| m.players.iter().filter(|p| (p.team == my_team) == mine).count() as u32;
    let (my_size, their_size) = (size(true), size(false));
    // A clutch needs a normal team fight: 2v4 needs at least 4 on the other side.
    if my_size < 2 || their_size < 2 {
        return Vec::new();
    }
    let mut rounds: Vec<u32> = m.kills.iter().map(|k| k.round).collect();
    rounds.sort_unstable();
    rounds.dedup();
    let mut out = Vec::new();
    for round in rounds {
        let mut kills: Vec<_> = m.kills.iter().filter(|k| k.round == round).collect();
        kills.sort_by_key(|k| k.at_ms);
        let mut dead: HashSet<&str> = HashSet::new();
        let (mut allies, mut enemies) = (my_size, their_size);
        // (when it started, allies, enemies), upgraded if a 2vX becomes a 1vX.
        let mut found: Option<(u64, u32, u32)> = None;
        for k in &kills {
            let Some(&team) = team_of.get(k.victim.as_str()) else { continue };
            if !dead.insert(k.victim.as_str()) {
                continue;
            }
            if team == my_team {
                allies = allies.saturating_sub(1);
            } else {
                enemies = enemies.saturating_sub(1);
            }
            if k.victim == me && allies > 0 {
                // You died with a teammate still up: whatever happens now is
                // their clutch (you're spectating it), not yours.
                found = None;
                break;
            }
            if dead.contains(me) {
                continue; // You're out: the clutch (if any) is over.
            }
            let now = if allies == 1 && enemies >= 2 {
                Some((1, enemies))
            } else if allies == 2 && enemies >= 4 {
                Some((2, enemies))
            } else {
                None
            };
            match (now, found) {
                (Some((a, e)), None) => found = Some((k.at_ms, a, e)),
                // Your partner in a 2vX fell: it's your 1vX now (kept from when it began).
                (Some((1, e)), Some((at, 2, _))) => found = Some((at, 1, e)),
                _ => {}
            }
        }
        let Some((at, allies, enemies)) = found else { continue };
        // It's only a clutch if the enemies left when it started all died,
        // and you killed most of them (all of them in a plain 1vX).
        let before: HashSet<&str> = kills.iter().filter(|k| k.at_ms < at).map(|k| k.victim.as_str()).collect();
        let left: Vec<&str> =
            m.players.iter().filter(|p| p.team != my_team && !before.contains(p.puuid.as_str())).map(|p| p.puuid.as_str()).collect();
        let killed_by = |id: &str| kills.iter().find(|k| k.victim == id && k.at_ms >= at).map(|k| k.killer.as_str());
        if left.iter().any(|id| killed_by(id).is_none()) {
            continue; // Someone survived, or the spike / a defuse decided it.
        }
        let mine = left.iter().filter(|id| killed_by(id) == Some(me)).count();
        if mine * 2 <= left.len() {
            continue;
        }
        let my_team_won = m.rounds.iter().find(|r| r.index == round).and_then(|r| r.winner.as_deref()).map(|w| w == my_team);
        if won_only && my_team_won != Some(true) {
            continue;
        }
        let last = kills.last().map_or(at, |k| k.at_ms);
        let next = m.rounds.iter().find(|r| r.index == round + 1).and_then(|r| r.start_ms);
        let end = next.map_or(last + AFTER_MS, |n| (last + AFTER_MS).min(n.max(last)));
        out.push(Clutch {
            round,
            allies,
            enemies,
            won: my_team_won,
            kills: kills.iter().filter(|k| k.killer == me && k.victim != me).count() as u32,
            start_ms: at.saturating_sub(BEFORE_MS),
            end_ms: end,
        });
    }
    out
}

/// Whether `them` played on your team in `m`.
pub fn teammates(m: &MatchSummary, me: &str, them: &str) -> bool {
    let team = |id: &str| m.players.iter().find(|p| p.puuid == id).map(|p| p.team.as_str());
    me != them && team(me).is_some() && team(me) == team(them)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::matches::{MatchKill, MatchPlayer, MatchRound};

    fn kill(round: u32, at_ms: u64, killer: &str, victim: &str) -> MatchKill {
        MatchKill { round, at_ms, in_round_ms: 0, killer: killer.into(), victim: victim.into(), weapon: None }
    }

    /// Five a side: me, a1-a4 on Blue; e1-e5 on Red. Round 1 starts at 0, round 2 at 100 s, round 3 at 200 s.
    fn game(kills: Vec<MatchKill>, winners: [&str; 3]) -> MatchSummary {
        let p = |id: &str, team: &str| MatchPlayer { puuid: id.into(), name: id.into(), team: team.into(), ..Default::default() };
        let mut players = vec![p("me", "Blue")];
        players.extend(["a1", "a2", "a3", "a4"].iter().map(|id| p(id, "Blue")));
        players.extend(["e1", "e2", "e3", "e4", "e5"].iter().map(|id| p(id, "Red")));
        MatchSummary {
            players,
            rounds: (0..3).map(|i| MatchRound { index: i, winner: Some(winners[i as usize].into()), start_ms: Some(u64::from(i) * 100_000) }).collect(),
            kills,
            ..Default::default()
        }
    }

    #[test]
    fn a_2v4_that_becomes_a_1v4_is_a_1v4() {
        let kills = vec![
            kill(0, 10_000, "e1", "a1"),
            kill(0, 11_000, "me", "e1"),
            kill(0, 20_000, "e2", "a2"),
            kill(0, 21_000, "e2", "a3"), // 2v4 starts here
            kill(0, 30_000, "e3", "a4"), // and becomes a 1v4
            kill(0, 40_000, "me", "e2"),
            kill(0, 45_000, "me", "e3"),
            kill(0, 46_000, "me", "e4"),
            kill(0, 47_000, "me", "e5"),
        ];
        let c = clutches(&game(kills, ["Blue", "Red", "Red"]), "me", true);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].label(), "1v4");
        assert_eq!((c[0].start_ms, c[0].end_ms, c[0].kills, c[0].won), (16_000, 53_000, 5, Some(true)));
    }

    #[test]
    fn two_against_five_that_becomes_a_1v4_starts_at_the_2v5() {
        let kills = vec![
            kill(1, 110_000, "e1", "a1"),
            kill(1, 111_000, "e1", "a2"),
            kill(1, 112_000, "e1", "a3"), // 2v5
            kill(1, 120_000, "me", "e1"),
            kill(1, 125_000, "e2", "a4"), // 1v4
            kill(1, 130_000, "me", "e2"),
            kill(1, 131_000, "me", "e3"),
            kill(1, 132_000, "me", "e4"),
            kill(1, 133_000, "me", "e5"),
        ];
        let c = clutches(&game(kills, ["Red", "Blue", "Red"]), "me", true);
        assert_eq!(c.len(), 1);
        assert_eq!((c[0].round, c[0].label().as_str(), c[0].start_ms, c[0].kills), (1, "1v4", 107_000, 5));
    }

    #[test]
    fn two_against_three_is_not_a_clutch() {
        let kills = vec![kill(0, 10_000, "e1", "a1"), kill(0, 11_000, "a2", "e1"), kill(0, 12_000, "e2", "a2"), kill(0, 13_000, "a3", "e2"), kill(0, 14_000, "e3", "a3")];
        assert!(clutches(&game(kills, ["Blue", "Red", "Red"]), "me", false).is_empty());
    }

    #[test]
    fn a_clutch_you_lose_is_not_clipped() {
        let kills = vec![
            kill(2, 210_000, "e1", "a1"),
            kill(2, 211_000, "e1", "a2"),
            kill(2, 212_000, "e1", "a3"),
            kill(2, 213_000, "e1", "a4"),
            kill(2, 215_000, "me", "e2"),
            kill(2, 220_000, "e1", "me"),
        ];
        let m = game(kills, ["Red", "Red", "Red"]);
        assert!(clutches(&m, "me", true).is_empty());
        assert!(clutches(&m, "me", false).is_empty());
    }

    #[test]
    fn dying_first_is_not_your_clutch() {
        let kills = vec![kill(0, 10_000, "e1", "me"), kill(0, 11_000, "e1", "a1"), kill(0, 12_000, "e1", "a2"), kill(0, 13_000, "e1", "a3")];
        assert!(clutches(&game(kills, ["Blue", "Red", "Red"]), "me", false).is_empty());
    }

    #[test]
    fn dying_in_a_2v4_is_not_your_clutch() {
        // 2v4, you die, your teammate wins the 1v4 while you spectate.
        let kills = vec![
            kill(0, 10_000, "e1", "a1"),
            kill(0, 11_000, "e1", "a2"),
            kill(0, 11_500, "a4", "e1"),
            kill(0, 12_000, "e2", "a3"), // 2v4: you and a4
            kill(0, 20_000, "e2", "me"),
            kill(0, 30_000, "a4", "e2"),
            kill(0, 31_000, "a4", "e3"),
            kill(0, 32_000, "a4", "e4"),
            kill(0, 33_000, "a4", "e5"),
        ];
        let m = game(kills, ["Blue", "Red", "Red"]);
        assert!(clutches(&m, "me", true).is_empty());
        assert!(clutches(&m, "me", false).is_empty());
    }

    #[test]
    fn a_2v5_where_your_partner_dies_first_is_still_yours() {
        let kills = vec![
            kill(0, 10_000, "e1", "a1"),
            kill(0, 11_000, "e1", "a2"),
            kill(0, 12_000, "e1", "a3"), // 2v5
            kill(0, 20_000, "e1", "a4"), // 1v5
            kill(0, 25_000, "me", "e1"),
            kill(0, 26_000, "me", "e2"),
            kill(0, 27_000, "me", "e3"),
            kill(0, 28_000, "me", "e4"),
            kill(0, 29_000, "me", "e5"),
        ];
        let c = clutches(&game(kills, ["Blue", "Red", "Red"]), "me", true);
        assert_eq!((c.len(), c[0].label().as_str()), (1, "1v5"));
    }

    #[test]
    fn a_clutch_with_no_kills_of_yours_is_not_clipped() {
        // You're the last one up, the spike does the rest.
        let kills = vec![kill(0, 10_000, "e1", "a1"), kill(0, 11_000, "e1", "a2"), kill(0, 12_000, "e1", "a3"), kill(0, 13_000, "e1", "a4")];
        let m = game(kills, ["Blue", "Red", "Red"]);
        assert!(clutches(&m, "me", true).is_empty());
        // A kill before the clutch started doesn't count.
        let kills = vec![kill(0, 9_000, "me", "e5"), kill(0, 10_000, "e1", "a1"), kill(0, 11_000, "e1", "a2"), kill(0, 12_000, "e1", "a3"), kill(0, 13_000, "e1", "a4")];
        assert!(clutches(&game(kills, ["Blue", "Red", "Red"]), "me", true).is_empty());
        // One kill and then the spike: not a clutch either.
        let kills = vec![kill(0, 10_000, "e1", "a1"), kill(0, 11_000, "e1", "a2"), kill(0, 12_000, "e1", "a3"), kill(0, 13_000, "e1", "a4"), kill(0, 20_000, "me", "e1")];
        assert!(clutches(&game(kills, ["Blue", "Red", "Red"]), "me", true).is_empty());
    }

    #[test]
    fn a_2v4_needs_most_of_the_kills_to_be_yours() {
        let base = || vec![kill(0, 10_000, "e1", "a1"), kill(0, 11_000, "e1", "a2"), kill(0, 11_500, "a4", "e1"), kill(0, 12_000, "e2", "a3")];
        // You 3, partner 1: yours.
        let mut k = base();
        k.extend([kill(0, 20_000, "me", "e2"), kill(0, 21_000, "me", "e3"), kill(0, 22_000, "a4", "e4"), kill(0, 23_000, "me", "e5")]);
        assert_eq!(clutches(&game(k, ["Blue", "Red", "Red"]), "me", true).len(), 1);
        // 2 each: theirs as much as yours, so no.
        let mut k = base();
        k.extend([kill(0, 20_000, "me", "e2"), kill(0, 21_000, "a4", "e3"), kill(0, 22_000, "a4", "e4"), kill(0, 23_000, "me", "e5")]);
        assert!(clutches(&game(k, ["Blue", "Red", "Red"]), "me", true).is_empty());
    }

    #[test]
    fn the_clip_stops_at_the_next_round() {
        let kills = vec![kill(0, 10_000, "e1", "a1"), kill(0, 11_000, "e1", "a2"), kill(0, 12_000, "e1", "a3"), kill(0, 13_000, "e1", "a4"), kill(0, 90_000, "me", "e2"), kill(0, 91_000, "me", "e3"), kill(0, 92_000, "me", "e4"), kill(0, 93_000, "me", "e5"), kill(0, 97_000, "me", "e1")];
        let c = clutches(&game(kills, ["Blue", "Red", "Red"]), "me", true);
        assert_eq!(c[0].end_ms, 100_000);
    }

    #[test]
    fn teammates_are_on_your_team() {
        let m = game(vec![], ["Blue", "Red", "Red"]);
        assert!(teammates(&m, "me", "a1"));
        assert!(!teammates(&m, "me", "e1"));
        assert!(!teammates(&m, "me", "me"));
        assert!(!teammates(&m, "me", "nobody"));
    }
}
