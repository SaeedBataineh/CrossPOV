import { test } from "node:test";
import assert from "node:assert/strict";
import { clipAt, clipStarts, dropIndex, exportPayload, moveClip, placeAudio, splitAt, totalLen, trimAudio, trimClip, type AClip, type Project, type VClip } from "../src/lib/editor.ts";

const clip = (id: string, start: number, end: number, speed: VClip["speed"] = 1): VClip => ({ id, path: `${id}.mp4`, name: id, thumb: null, duration: 30, start, end, volume: 1, speed });
const song = (id: string, track: 1 | 2, at: number, start: number, end: number): AClip => ({ id, path: `${id}.mp3`, name: id, track, at, duration: 60, start, end, volume: 1 });

test("clips play end to end, sped-up clips take less time", () => {
  const clips = [clip("a", 2, 12), clip("b", 0, 8, 2)];
  assert.deepEqual(clipStarts(clips), [0, 10]);
  assert.equal(totalLen({ name: "x", clips, audio: [] }), 14);
  assert.deepEqual(clipAt(clips, 5), { index: 0, fileTime: 7 });
  assert.deepEqual(clipAt(clips, 11), { index: 1, fileTime: 2 });
  assert.deepEqual(clipAt(clips, 99), { index: 1, fileTime: 8 }, "past the end stays on the last frame");
  assert.equal(clipAt([], 1), null);
});

test("split cuts the clip under the playhead in two", () => {
  const p: Project = { name: "x", clips: [clip("a", 2, 12), clip("b", 0, 8, 2)], audio: [song("s", 1, 3, 0, 20)] };
  const v = splitAt(p, 4)!;
  assert.equal(v.clips.length, 3);
  assert.deepEqual([v.clips[0].start, v.clips[0].end, v.clips[1].start, v.clips[1].end], [2, 6, 6, 12]);
  assert.notEqual(v.clips[0].id, v.clips[1].id);
  assert.equal(totalLen(v), totalLen(p), "nothing is lost");
  const fast = splitAt(p, 12, { kind: "v", id: "b" })!;
  assert.deepEqual([fast.clips[1].end, fast.clips[2].start], [4, 4], "2 s into a double-speed clip is 4 s into its file");
  const a = splitAt(p, 10, { kind: "a", id: "s" })!;
  assert.deepEqual(a.audio.map((x) => [x.at, x.start, x.end]), [[3, 0, 7], [10, 7, 20]]);
  assert.equal(splitAt(p, 0.1, { kind: "v", id: "a" }), null, "too close to its start");
});

test("trims stay inside the file and never shrink to nothing", () => {
  const c = clip("a", 2, 12);
  assert.equal(trimClip(c, "start", -5).start, 0);
  assert.equal(trimClip(c, "start", 50).start, 12 - 0.3);
  assert.equal(trimClip(c, "end", 99).end, 30);
  const s = song("s", 1, 5, 4, 10);
  const t = trimAudio(s, "start", 6);
  assert.deepEqual([t.start, t.at], [6, 7], "trimming a song's start moves where it starts");
  assert.deepEqual([trimAudio(s, "start", 0).start, trimAudio(s, "start", 0).at], [0, 1]);
  assert.deepEqual([trimAudio(song("s", 1, 1, 4, 10), "start", 0).start], [3], "never before the timeline's start");
});

test("moving and dropping clips on the video track", () => {
  const clips = [clip("a", 0, 10), clip("b", 0, 10), clip("c", 0, 10)];
  assert.deepEqual(moveClip(clips, 0, 2).map((c) => c.id), ["b", "c", "a"]);
  assert.equal(dropIndex(clips, 0), 0);
  assert.equal(dropIndex(clips, 14), 1);
  assert.equal(dropIndex(clips, 16), 2);
  assert.equal(dropIndex(clips, 99), 3);
  assert.equal(dropIndex(clips, 6, "a"), 1, "the dragged clip doesn't count");
});

test("audio goes where there's room", () => {
  const audio = [song("s", 1, 0, 0, 20)];
  assert.deepEqual(placeAudio(audio, 5, 3), { track: 2, at: 5 });
  assert.deepEqual(placeAudio(audio, 25, 3), { track: 1, at: 25 });
  const payload = exportPayload({ name: "n", clips: [clip("a", 1, 2)], audio });
  assert.deepEqual(payload.clips[0], { path: "a.mp4", start: 1, end: 2, volume: 1, speed: 1 });
  assert.deepEqual(payload.audio[0], { path: "s.mp3", at: 0, start: 0, end: 20, volume: 1 });
});
