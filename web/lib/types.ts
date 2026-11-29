/** Shapes returned by the CrossPOV server (`server/src/index.ts`), shared with the desktop app. */

export interface MatchPlayer {
  puuid: string;
  name: string;
  tag: string;
  team: string;
  agent: string;
  kills: number;
  deaths: number;
  assists: number;
}

export interface MatchKill {
  round: number;
  atMs: number;
  inRoundMs: number;
  killer: string;
  victim: string;
  weapon: string | null;
}

export interface MatchSummary {
  id: string;
  map: string;
  mode: string;
  region: string;
  startedAt: string;
  lengthMs: number;
  teams: { id: string; won: boolean; roundsWon: number }[];
  players: MatchPlayer[];
  rounds: { index: number; winner: string | null; startMs: number | null }[];
  kills: MatchKill[];
}

/** A player in a match who was live on Twitch when it started. */
export interface LiveStreamer {
  puuid: string;
  channel: { login: string; displayName: string; avatar?: string | null };
  vod: { url: string; offsetSec: number; durationSec: number; live: boolean } | null;
}

/** A match with the person it's about and the streamers in it. */
export interface MatchView {
  match: MatchSummary;
  /** The player whose match this is (the visitor, or the sample player). */
  me: MatchPlayer;
  streamers: LiveStreamer[];
}

export type DataSource = "live" | "sample";
