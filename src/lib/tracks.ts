// Which audio track each sound goes on in a clip. Same rules as `plan` in
// src-tauri/src/tracks.rs: track 1 always has everything; each source also
// gets its own track (2-6), the next free one unless one was picked.

import type { Settings } from "./settings";

export const MAX_TRACKS = 6;
/** The tracks a source can be put on. */
export const SOURCE_TRACKS = [2, 3, 4, 5, 6];

export interface TrackPlan {
  /** The game's (or desktop's) own track; 0 when it isn't recorded. */
  game: number;
  mic: number;
  /** Each of `settings.apps`' own track, in order; 0 when not recorded. */
  apps: number[];
}

type Audio = Pick<Settings, "audioMode" | "gameAudio" | "gameTrack" | "microphone" | "micTrack" | "apps">;

export function trackPlan(s: Audio): TrackPlan {
  const desktop = s.audioMode === "desktop";
  const picked: number[] = [];
  const srcs: number[] = [];
  const add = (on: boolean, t: number | undefined) => {
    if (!on) return -1;
    srcs.push(t ?? 0);
    return srcs.length - 1;
  };
  const game = add(s.gameAudio, s.gameTrack);
  const mic = add(s.microphone, s.micTrack);
  const apps = s.apps.map((a) => add(a.enabled && !desktop, a.track));
  const ok = (t: number) => t >= 2 && t <= MAX_TRACKS;
  for (const t of srcs) if (ok(t)) picked.push(t);
  const tracks = srcs.map((t) => {
    if (ok(t)) return t;
    const free = SOURCE_TRACKS.find((n) => !picked.includes(n)) ?? MAX_TRACKS;
    picked.push(free);
    return free;
  });
  const at = (i: number) => (i < 0 ? 0 : tracks[i]);
  return { game: at(game), mic: at(mic), apps: apps.map(at) };
}
