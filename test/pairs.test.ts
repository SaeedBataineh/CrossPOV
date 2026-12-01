import { test } from "node:test";
import assert from "node:assert/strict";
import { clockZero, clipSpan, fightMarks, findPairs } from "../src/lib/pairs.ts";
import type { ClipInfo, MatchSummary } from "../src/lib/backend.ts";

const ME = "me";

/**
 * A real deathmatch on Bind (2026-11-29). VALORANT's log: in game at
 * 21:47:57.659 UTC, so the match clock starts 9 s later (src-tauri autoclip.rs).
 * You died at 114.541 s and 149.288 s on that clock.
 */
const match: MatchSummary = {
  id: "817f8f0a-aa56-401e-8d93-9e616337a034",
  map: "Bind",
  mode: "Deathmatch",
  region: "eu",
  startedAt: "2026-11-29T21:47:37.022Z",
  lengthMs: 433_951,
  teams: [],
  players: [],
  rounds: [{ index: 0, winner: null, startMs: 42_327 }],
  kills: [
    { round: 0, atMs: 94_543, inRoundMs: 0, killer: ME, victim: "a", weapon: null },
    { round: 0, atMs: 114_541, inRoundMs: 0, killer: "astra", victim: ME, weapon: null },
    { round: 0, atMs: 149_288, inRoundMs: 0, killer: "666", victim: ME, weapon: null },
    { round: 0, atMs: 120_000, inRoundMs: 0, killer: "x", victim: "y", weapon: null },
  ],
  clockZeroMs: 1_795_988_877_659 + 9_000,
};

/** The auto-clip of that match: 65.707 s, file time 2026-11-29 21:50:40.639 UTC. */
const clip: ClipInfo = {
  path: "C:/Clips/Clip_2026-11-30_00-49-34_R1_ACE.mp4",
  name: "Clip_2026-11-30_00-49-34_R1_ACE",
  kind: "mine",
  createdMs: 1_795_989_040_639,
  durationSec: 65.707,
} as ClipInfo;

test("kill marks land on the kills in the video", () => {
  const marks = fightMarks(clip, match, ME, undefined, [match]);
  // In the video: death screen between 26.5 and 26.8 s, and the second death
  // at about 61.3 s (its respawn countdown). Your kill at 94.5 s: 6.3 s in.
  assert.equal(marks.length, 3, "only your own kills and deaths");
  const [kill, death1, death2] = marks;
  assert.ok(Math.abs(kill - 6.27) < 0.05, `kill at ${kill}`);
  assert.ok(Math.abs(death1 - 26.6) < 1, `first death mark at ${death1} s, seen at 26.6 s`);
  assert.ok(Math.abs(death2 - 61.3) < 1, `second death mark at ${death2} s, seen at 61.3 s`);
});

test("before the fix: marks counted from the match data's start, a minute off", () => {
  const old = fightMarks(clip, { ...match, clockZeroMs: Date.parse(match.startedAt) }, ME, undefined, [match]);
  // The second death (seen at 61.3 s) was drawn at 31.4 s; the first not at all.
  assert.deepEqual(old.map((t) => Math.round(t * 10) / 10), [31.4]);
});

test("without the app's saved start, a guess by mode", () => {
  const started = Date.parse(match.startedAt);
  assert.equal(clockZero({ ...match, clockZeroMs: undefined }), started + 30_000, "deathmatch: no agent select");
  const comp = { ...match, clockZeroMs: null, rounds: [match.rounds[0], { index: 1, winner: null, startMs: 100_000 }] };
  assert.equal(clockZero(comp), started + 115_000);
});

test("a streamer clip of the same fight lines up with yours", () => {
  // Streamer clips start `matchStartSec` into the match clock.
  const theirs = { path: "C:/Clips/streamer.mp4", name: "streamer", kind: "theirs", createdMs: 0, durationSec: 20, matchId: match.id, matchStartSec: 104.541 } as ClipInfo;
  const span = clipSpan(theirs, [match])!;
  assert.equal(span[0], match.clockZeroMs! + 104_541);
  const [pair] = findPairs([clip, theirs], [match]);
  // Their clip starts 10 s before your first death, which is 26.3 s into yours.
  assert.ok(Math.abs(pair.offsetSec - (26.27 - 10)) < 0.05, `offset ${pair.offsetSec}`);
  // On their clip, the death is 10 s in.
  assert.deepEqual(fightMarks(theirs, match, ME, "astra", [match]), [10]);
});
