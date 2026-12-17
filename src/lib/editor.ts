// The video editor's timeline, as plain data and pure functions (tested in
// test/editor.test.ts). The video track holds clips end to end, in order;
// the two audio tracks hold your own audio files, placed anywhere.

/** A clip on the video track: which part of the file plays, how loud and how fast. */
export interface VClip {
  id: string;
  path: string;
  name: string;
  thumb: string | null;
  /** The whole file's length, in seconds. */
  duration: number;
  /** The part used, in seconds into the file. */
  start: number;
  end: number;
  /** 0..1 */
  volume: number;
  speed: Speed;
}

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
export function clipStarts(clips: VClip[]): number[] {
  const out: number[] = [];
  let t = 0;
  for (const c of clips) {
    out.push(t);
    t += clipLen(c);
  }
  return out;
}

/** The finished video's length: the video track, end to end. */
export const totalLen = (p: Project) => p.clips.reduce((n, c) => n + clipLen(c), 0);

/** The clip at timeline time `t`, and how far into its file that is. */
export function clipAt(clips: VClip[], t: number): { index: number; fileTime: number } | null {
  const starts = clipStarts(clips);
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const end = starts[i] + clipLen(c);
    if (t < end - 1e-6 || i === clips.length - 1) {
      const into = Math.min(Math.max(t - starts[i], 0), clipLen(c));
      return { index: i, fileTime: c.start + into * c.speed };
    }
  }
  return null;
}

/** Splits the clip (video or audio) under timeline time `t` into two. Null when `t` isn't inside one far enough from its ends. */
export function splitAt(p: Project, t: number, which?: { kind: "v" | "a"; id: string }): Project | null {
  if (!which || which.kind === "v") {
    const starts = clipStarts(p.clips);
    const i = which ? p.clips.findIndex((c) => c.id === which.id) : p.clips.findIndex((c, k) => t > starts[k] && t < starts[k] + clipLen(c));
    if (i < 0) return null;
    const c = p.clips[i];
    const cut = c.start + (t - starts[i]) * c.speed;
    if (cut - c.start < MIN_LEN || c.end - cut < MIN_LEN) return null;
    const a: VClip = { ...c, end: cut };
    const b: VClip = { ...c, id: newId(), start: cut };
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

/** Trims a video clip's start or end to `fileTime` (seconds into its file), kept inside the file and at least MIN_LEN long. */
export function trimClip(c: VClip, edge: "start" | "end", fileTime: number): VClip {
  if (edge === "start") return { ...c, start: Math.min(Math.max(fileTime, 0), c.end - MIN_LEN) };
  return { ...c, end: Math.max(Math.min(fileTime, c.duration), c.start + MIN_LEN) };
}

/** Trims an audio clip's start (its place on the timeline moves with it) or end. */
export function trimAudio(a: AClip, edge: "start" | "end", fileTime: number): AClip {
  if (edge === "start") {
    const start = Math.min(Math.max(fileTime, 0, a.start - a.at), a.end - MIN_LEN);
    return { ...a, start, at: a.at + (start - a.start) };
  }
  return { ...a, end: Math.max(Math.min(fileTime, a.duration), a.start + MIN_LEN) };
}

/** Moves a video clip to position `to` on the track. */
export function moveClip(clips: VClip[], from: number, to: number): VClip[] {
  if (from === to || from < 0 || from >= clips.length) return clips;
  const out = clips.slice();
  const [c] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, c);
  return out;
}

/** Which position a clip dropped at timeline time `t` goes to: before the first clip whose middle is after `t`. */
export function dropIndex(clips: VClip[], t: number, skip?: string): number {
  const rest = skip ? clips.filter((c) => c.id !== skip) : clips;
  const starts = clipStarts(rest);
  const i = rest.findIndex((c, k) => t < starts[k] + clipLen(c) / 2);
  return i < 0 ? rest.length : i;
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
    clips: p.clips.map((c) => ({ path: c.path, start: c.start, end: c.end, volume: c.volume, speed: c.speed })),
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
