import { test } from "node:test";
import assert from "node:assert/strict";
import { trackPlan } from "../src/lib/tracks.ts";

const base = { audioMode: "game" as const, gameAudio: true, gameTrack: 0, microphone: true, micTrack: 0, apps: [] as { exe: string; enabled: boolean; volume: number; track?: number }[] };

test("gives each source its own track", () => {
  const p = trackPlan({ ...base, apps: [{ exe: "Discord.exe", enabled: true, volume: 100 }, { exe: "Spotify.exe", enabled: true, volume: 100 }] });
  assert.deepEqual(p, { game: 2, mic: 3, apps: [4, 5] });
});
test("keeps picked tracks and fills around them", () => {
  const p = trackPlan({ ...base, gameTrack: 3, apps: [{ exe: "Discord.exe", enabled: true, volume: 100, track: 3 }] });
  assert.deepEqual(p, { game: 3, mic: 2, apps: [3] });
});
test("shares the last track when there are too many", () => {
  const apps = Array.from({ length: 6 }, (_, i) => ({ exe: `A${i}.exe`, enabled: true, volume: 100 }));
  assert.deepEqual(trackPlan({ ...base, microphone: false, apps }).apps, [3, 4, 5, 6, 6, 6]);
});
test("gives off sources no track", () => {
  assert.deepEqual(trackPlan({ ...base, gameAudio: false, microphone: false, apps: [{ exe: "D.exe", enabled: false, volume: 100 }] }), { game: 0, mic: 0, apps: [0] });
  assert.deepEqual(trackPlan({ ...base, audioMode: "desktop", apps: [{ exe: "D.exe", enabled: true, volume: 100 }] }).apps, [0]);
});
