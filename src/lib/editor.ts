// The video editor's timeline, as plain data and pure functions (tested in
// test/editor.test.ts). Every track holds items placed anywhere, like any
// video editor: trimming or moving one never shifts the others, and gaps
// stay gaps (black and silent in the export). Video clips never overlap.

/** A clip on the video track: which part of the file plays, how loud and how fast. */
export interface VClip {
  id: string;
  path: string;
  name: string;
  thumb: string | null;
  /** Where it starts on the timeline, in seconds. */
  at: number;
  /** The whole file's length, in seconds. */
  duration: number;
  /** The part used, in seconds into the file. */
  start: number;
  end: number;
  /** 0..1 */
  volume: number;
  speed: Speed;
  /** The clip's own source tracks (game, mic, Discord...) with their volumes 0..1. Missing for clips with one mixed track. */
  sources?: SourceTrack[];
}

/** One of a clip's source tracks: its audio stream in the file (0 is track 1, everything). */
export interface SourceTrack {
  index: number;
  name: string;
  volume: number;
}

/** Whether the clip's sound comes from its source tracks (one was turned up or down) instead of track 1. */
export const mixesSources = (c: VClip) => Boolean(c.sources?.some((s) => Math.abs(s.volume - 1) > 1e-3));

/** An audio file on audio track 1 or 2. */
export interface AClip {
  id: string;
  path: string;
  name: string;
  track: 1 | 2;
  /** Where it starts on the timeline, in seconds. */
  at: number;
  /** The whole file's length, in seconds. */
  duration: number;
  /** The part used, in seconds into the file. */
  start: number;
  end: number;
  volume: number;
}

export interface Project {
  name: string;
  clips: VClip[];
  audio: AClip[];
}

export type Speed = 0.5 | 1 | 1.5 | 2;
export const SPEEDS: Speed[] = [0.5, 1, 1.5, 2];

/** Nothing shorter than this, in seconds of the file. */
export const MIN_LEN = 0.3;

export const emptyProject = (): Project => ({ name: "My edit", clips: [], audio: [] });

let counter = 0;
export const newId = () => `${Date.now().toString(36)}-${(counter++).toString(36)}`;

/** How long a clip lasts on the timeline. */
export const clipLen = (c: VClip) => (c.end - c.start) / c.speed;
export const audioLen = (a: AClip) => a.end - a.start;

/** Where each clip starts on the timeline. */
export const clipStarts = (clips: VClip[]): number[] => clips.map((c) => c.at);
export const clipEnd = (c: VClip) => c.at + clipLen(c);

/** Clips in timeline order. */
export const byTime = (clips: VClip[]) => clips.slice().sort((a, b) => a.at - b.at);

/** The finished video's length: up to the end of the last clip. */
export const totalLen = (p: Project) => p.clips.reduce((n, c) => Math.max(n, clipEnd(c)), 0);

/** Older saved edits had no `at`: their clips played end to end. */
export function migrate(p: Project): Project {
  if (p.clips.every((c) => typeof c.at === "number" && Number.isFinite(c.at))) return p;
  let t = 0;
  const clips = p.clips.map((c) => {
    const out = { ...c, at: t };
    t += clipLen(out);
    return out;
  });
  return { ...p, clips };
}

/** The clip at timeline time `t`, and how far into its file that is. Null in a gap. At the very end, the last frame. */
export function clipAt(clips: VClip[], t: number): { index: number; fileTime: number } | null {
  let last = -1;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    if (t >= c.at - 1e-6 && t < clipEnd(c) - 1e-6) return { index: i, fileTime: c.start + Math.max(0, t - c.at) * c.speed };
    if (last < 0 || clipEnd(c) > clipEnd(clips[last])) last = i;
  }
  if (last >= 0 && t >= clipEnd(clips[last]) - 1e-6) return { index: last, fileTime: clips[last].end };
  return null;
}

/** Splits the clip (video or audio) under timeline time `t` into two. Null when `t` isn't inside one far enough from its ends. */
export function splitAt(p: Project, t: number, which?: { kind: "v" | "a"; id: string }): Project | null {
  if (!which || which.kind === "v") {
    const i = which ? p.clips.findIndex((c) => c.id === which.id) : p.clips.findIndex((c) => t > c.at && t < clipEnd(c));
    if (i < 0) return null;
    const c = p.clips[i];
    const cut = c.start + (t - c.at) * c.speed;
    if (cut - c.start < MIN_LEN || c.end - cut < MIN_LEN) return null;
    const a: VClip = { ...c, end: cut };
    const b: VClip = { ...c, id: newId(), start: cut, at: t };
    return { ...p, clips: [...p.clips.slice(0, i), a, b, ...p.clips.slice(i + 1)] };
  }
  const i = p.audio.findIndex((x) => x.id === which.id);
  if (i < 0) return null;
  const x = p.audio[i];
  const cut = x.start + (t - x.at);
  if (cut - x.start < MIN_LEN || x.end - cut < MIN_LEN) return null;
  const a: AClip = { ...x, end: cut };
  const b: AClip = { ...x, id: newId(), start: cut, at: t };
  return { ...p, audio: [...p.audio.slice(0, i), a, b, ...p.audio.slice(i + 1)] };
}

/** The room around clip `c` on the video track: where the clip before it ends and the one after it starts. */
function room(c: VClip, clips: VClip[]): { from: number; to: number } {
  let from = 0;
  let to = Infinity;
  for (const o of clips) {
    if (o.id === c.id) continue;
    if (clipEnd(o) <= c.at + 1e-6) from = Math.max(from, clipEnd(o));
    else if (o.at >= c.at - 1e-6) to = Math.min(to, o.at);
  }
  return { from, to };
}

/**
 * Trims a video clip's start or end to `fileTime` (seconds into its file).
 * The other edge stays put on the timeline: trimming the start leaves a gap
 * before the clip, it doesn't pull the clip left. Kept inside the file, at
 * least MIN_LEN long, and never over its neighbours in `clips`.
 */
export function trimClip(c: VClip, edge: "start" | "end", fileTime: number, clips: VClip[] = []): VClip {
  const { from, to } = room(c, clips);
  if (edge === "start") {
    const earliest = Math.max(0, c.start - (c.at - from) * c.speed);
    const start = Math.min(Math.max(fileTime, earliest), c.end - MIN_LEN);
    return { ...c, start, at: c.at + (start - c.start) / c.speed };
  }
  const latest = Math.min(c.duration, c.start + (to - c.at) * c.speed);
  return { ...c, end: Math.max(Math.min(fileTime, latest), c.start + MIN_LEN) };
}

/** Trims an audio clip's start (the end stays put on the timeline) or end. */
export function trimAudio(a: AClip, edge: "start" | "end", fileTime: number): AClip {
  if (edge === "start") {
    const start = Math.min(Math.max(fileTime, 0, a.start - a.at), a.end - MIN_LEN);
    return { ...a, start, at: a.at + (start - a.start) };
  }
  return { ...a, end: Math.max(Math.min(fileTime, a.duration), a.start + MIN_LEN) };
}

/**
 * Where something `len` long goes on the video track when you want it at
 * `want`: right there if it fits, else the nearest spot that does, so it
 * never covers another clip. `skip`: the clip being moved.
 */
export function freeSpot(clips: VClip[], len: number, want: number, skip?: string): number {
  const others = byTime(clips.filter((c) => c.id !== skip));
  const gaps: [number, number][] = [];
  let t = 0;
  for (const o of others) {
    if (o.at - t >= len - 1e-6) gaps.push([t, o.at - len]);
    t = Math.max(t, clipEnd(o));
  }
  gaps.push([t, Infinity]);
  let best = t;
  let dist = Infinity;
  for (const [lo, hi] of gaps) {
    const at = Math.min(Math.max(want, lo), hi);
    if (Math.abs(at - want) < dist) {
      dist = Math.abs(at - want);
      best = at;
    }
  }
  return Math.max(0, best);
}

/** Moves video clip `id` as close to `want` as it fits. */
export function moveClip(clips: VClip[], id: string, want: number): VClip[] {
  const c = clips.find((x) => x.id === id);
  if (!c) return clips;
  const at = freeSpot(clips, clipLen(c), want, id);
  return byTime(clips.map((x) => (x.id === id ? { ...x, at } : x)));
}

/** The first free spot at or after `at` on an audio track for something `len` long, or `at` on the other track if it fits there. */
export function placeAudio(audio: AClip[], at: number, len: number, prefer: 1 | 2 = 1): { track: 1 | 2; at: number } {
  const free = (track: 1 | 2, t: number) => audio.every((a) => a.track !== track || t + len <= a.at + 1e-6 || t >= a.at + audioLen(a) - 1e-6);
  for (const track of [prefer, prefer === 1 ? 2 : 1] as const) if (free(track, at)) return { track, at };
  return { track: prefer, at };
}

/** The project as the export command takes it. */
export function exportPayload(p: Project) {
  return {
    name: p.name,
    clips: byTime(p.clips).map((c) => ({ path: c.path, at: c.at, start: c.start, end: c.end, volume: c.volume, speed: c.speed, sources: (c.sources ?? []).map((s) => ({ index: s.index, volume: s.volume })) })),
    audio: p.audio.map((a) => ({ path: a.path, at: a.at, start: a.start, end: a.end, volume: a.volume })),
  };
}

/** "1:05.2" */
export function fmtTime(t: number, tenths = true): string {
  const s = Math.max(0, t);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  const sec = tenths ? rest.toFixed(1).padStart(4, "0") : String(Math.floor(rest)).padStart(2, "0");
  return `${m}:${sec}`;
}

/** Ruler steps that leave room for the labels at `pxPerSec`. */
export function rulerStep(pxPerSec: number): { minor: number; major: number } {
  for (const [minor, major] of [[0.5, 1], [1, 5], [2, 10], [5, 30], [10, 60], [30, 120], [60, 300]] as const) {
    if (major * pxPerSec >= 70) return { minor, major };
  }
  return { minor: 60, major: 600 };
}
