/**
 * Sample matches for when the CrossPOV server can't be reached (local
 * development, offline). Ported from the desktop app's `src/lib/demoData.ts`.
 * Every name is made up; pages label this data "Sample data".
 */
import type { LiveStreamer, MatchPlayer, MatchSummary, MatchView } from "./types";

export const SAMPLE_RIOT_ID = "DemoPlayer#CPV";

const MIN = 60_000;

function player(puuid: string, name: string, tag: string, team: string, agent: string, kda: [number, number, number]): MatchPlayer {
  return { puuid, name, tag, team, agent, kills: kda[0], deaths: kda[1], assists: kda[2] };
}

const PLAYERS: MatchPlayer[] = [
  player("me", "DemoPlayer", "CPV", "Blue", "Jett", [25, 14, 4]),
  player("t1", "Nova", "7781", "Blue", "Sova", [18, 10, 8]),
  player("t2", "kestrel", "EUW", "Blue", "Omen", [16, 14, 7]),
  player("t3", "frostbyte", "000", "Blue", "Killjoy", [15, 13, 5]),
  player("t4", "Mango", "2210", "Blue", "Skye", [7, 15, 3]),
  player("s2", "streamer_two", "TTV", "Red", "Raze", [17, 15, 2]),
  player("e1", "Quill", "4410", "Red", "Clove", [17, 20, 6]),
  player("s1", "streamer_one", "LIVE", "Red", "Reyna", [14, 16, 7]),
  player("e2", "Orbit", "321", "Red", "Neon", [10, 16, 3]),
  player("e3", "Pyre", "0001", "Red", "Cypher", [8, 14, 4]),
];

/** A plausible match: who won each round, your kills and deaths, and a few fights with the streamers. */
function match(id: string, map: string, mode: string, minutesAgo: number, won: number[], streamerFights: Record<number, string>, me: MatchPlayer): MatchSummary {
  const myKills = [1, 2, 0, 1, 3, 0, 2, 1, 1, 0, 2, 1, 1, 5, 0, 1, 1, 2, 0, 1, 1, 1, 2, 0];
  const enemies = ["e1", "e2", "e3", "s2", "s1"];
  const kills: MatchSummary["kills"] = [];
  won.forEach((w, r) => {
    const base = r * 100_000;
    const fightWith = streamerFights[r];
    for (let j = 0; j < myKills[r % myKills.length]; j++) {
      const victim = j === 0 && fightWith && w ? fightWith : enemies[(r + j) % 3];
      kills.push({ round: r, atMs: base + 18_000 + j * 6_000, inRoundMs: 18_000 + j * 6_000, killer: "me", victim, weapon: "Vandal" });
    }
    if (!w) kills.push({ round: r, atMs: base + 61_000, inRoundMs: 61_000, killer: fightWith ?? enemies[r % 3], victim: "me", weapon: "Phantom" });
  });
  const blue = won.filter(Boolean).length;
  return {
    id,
    map,
    mode,
    region: "eu",
    startedAt: new Date(Date.now() - minutesAgo * MIN).toISOString(),
    lengthMs: won.length * 100_000,
    teams: [
      { id: "Blue", won: blue > won.length - blue, roundsWon: blue },
      { id: "Red", won: won.length - blue > blue, roundsWon: won.length - blue },
    ],
    players: PLAYERS.map((p) => (p.puuid === "me" ? me : p)),
    rounds: won.map((w, i) => ({ index: i, winner: w ? "Blue" : "Red", startMs: i * 100_000 })),
    kills: kills.sort((a, b) => a.atMs - b.atMs),
  };
}

const live = (puuid: string, login: string, offsetSec: number): LiveStreamer => ({
  puuid,
  channel: { login, displayName: login },
  vod: { url: "https://www.twitch.tv/videos/demo", offsetSec, durationSec: 14_400, live: false },
});

export function sampleMatches(): MatchView[] {
  const me = PLAYERS[0];
  const as = (agent: string, kda: [number, number, number]) => player("me", "DemoPlayer", "CPV", "Blue", agent, kda);
  return [
    {
      match: match("demo-ascent", "Ascent", "Competitive", 70, [1, 1, 0, 1, 1, 0, 1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1], { 2: "s2", 8: "s2", 13: "s2", 16: "s1" }, me),
      me,
      streamers: [live("s2", "streamer_two", 4360), live("s1", "streamer_one", 310)],
    },
    {
      match: match("demo-lotus", "Lotus", "Competitive", 200, [0, 1, 0, 0, 1, 1, 0, 1, 0, 1, 0, 0, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0], { 10: "e1" }, as("Omen", [19, 17, 9])),
      me: as("Omen", [19, 17, 9]),
      streamers: [{ puuid: "e1", channel: { login: "nightowl_val", displayName: "nightowl_val" }, vod: null }],
    },
    {
      match: match("demo-bind", "Bind", "Competitive", 26 * 60, [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1, 0, 1, 1], {}, as("Raze", [22, 15, 6])),
      me: as("Raze", [22, 15, 6]),
      streamers: [],
    },
    {
      match: match("demo-haven", "Haven", "Unrated", 27 * 60, [1, 1, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1], {}, as("Sova", [16, 9, 11])),
      me: as("Sova", [16, 9, 11]),
      streamers: [],
    },
  ];
}
