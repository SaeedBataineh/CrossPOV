import type { MatchPlayer, MatchSummary, MatchView } from "./types";

/** "Won 14–8", "Lost 9–13" or "Draw 12–12" from the player's team's side. */
export function result(m: MatchSummary, me: MatchPlayer): { outcome: "win" | "loss" | "draw"; us: number; them: number } {
  const ours = m.teams.find((t) => t.id === me.team);
  const theirs = m.teams.find((t) => t.id !== me.team);
  const us = ours?.roundsWon ?? 0;
  const them = theirs?.roundsWon ?? 0;
  return { outcome: us > them ? "win" : us < them ? "loss" : "draw", us, them };
}

/** How many times two players killed each other in a match. */
export function fightsBetween(m: MatchSummary, a: string, b: string): number {
  return m.kills.filter((k) => (k.killer === a && k.victim === b) || (k.killer === b && k.victim === a)).length;
}

/** The first round where the player and this streamer fought, 1-based, and who won it. */
export function firstFight(m: MatchSummary, me: string, them: string): { round: number; youWon: boolean } | null {
  const k = m.kills.find((x) => (x.killer === me && x.victim === them) || (x.killer === them && x.victim === me));
  return k ? { round: k.round + 1, youWon: k.killer === me } : null;
}

export function kd(p: MatchPlayer): string {
  return (p.kills / Math.max(1, p.deaths)).toFixed(2);
}

/** "1 h ago", "yesterday", "3 days ago". */
export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

export function minutes(ms: number): string {
  return `${Math.round(ms / 60_000)} min`;
}

/** Summary numbers across a set of matches. */
export function totals(views: MatchView[]) {
  let wins = 0;
  let kills = 0;
  let deaths = 0;
  let fights = 0;
  const met = new Set<string>();
  for (const v of views) {
    if (result(v.match, v.me).outcome === "win") wins++;
    kills += v.me.kills;
    deaths += v.me.deaths;
    for (const s of v.streamers) {
      met.add(s.channel.login);
      fights += fightsBetween(v.match, v.me.puuid, s.puuid);
    }
  }
  return {
    matches: views.length,
    wins,
    kd: (kills / Math.max(1, deaths)).toFixed(2),
    streamers: met.size,
    fights,
    withStreamers: views.filter((v) => v.streamers.length > 0).length,
  };
}
