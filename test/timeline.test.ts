import { test } from "node:test";
import assert from "node:assert/strict";
import { nearestKey, parseMoov } from "../src/lib/keyframes.ts";
import { clampView, clock, follow, rulerLabel, rulerStep, zoomView } from "../src/lib/timeline.ts";

// --- A tiny MP4 index, built box by box -----------------------------------

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const str = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, ...body: number[][]) => {
  const inner = body.flat();
  return [...u32(8 + inner.length), ...str(type), ...inner];
};
const full = (type: string, version: number, ...body: number[][]) => box(type, [version, 0, 0, 0], ...body);

/**
 * A video track like CrossPOV's recordings: 1/1000 timescale, frames 8 or 9
 * ticks apart (120 fps), a keyframe every 240 frames, B-frames shifted by
 * `ctts`, and an edit list that skips the first `skip` ticks.
 */
function moov({ frames = 720, every = 240, skip = 0, withStss = true, ctts = 0 } = {}) {
  const sync = Array.from({ length: Math.ceil(frames / every) }, (_, i) => i * every + 1);
  const deltas: [number, number][] = [];
  for (let i = 0; i < frames; i++) {
    const d = i % 3 === 2 ? 9 : 8; // 8, 8, 9 … ≈ 8.33 ms
    const last = deltas[deltas.length - 1];
    if (last && last[1] === d) last[0]++;
    else deltas.push([1, d]);
  }
  const stbl = box(
    "stbl",
    full("stts", 0, u32(deltas.length), deltas.flatMap(([c, d]) => [...u32(c), ...u32(d)])),
    ...(withStss ? [full("stss", 0, u32(sync.length), sync.flatMap(u32))] : []),
    ...(ctts ? [full("ctts", 0, u32(1), u32(frames), u32(ctts))] : []),
  );
  const mdia = box(
    "mdia",
    full("mdhd", 0, u32(0), u32(0), u32(1000), u32(6000), [0, 0, 0, 0]),
    full("hdlr", 0, u32(0), str("vide"), u32(0), u32(0), u32(0), [0]),
    box("minf", stbl),
  );
  const edts = skip ? [box("edts", full("elst", 0, u32(1), u32(6000), u32(skip), u32(0x10000)))] : [];
  const sound = box("trak", box("mdia", full("hdlr", 0, u32(0), str("soun"), u32(0), u32(0), u32(0), [0])));
  return new Uint8Array(box("moov", full("mvhd", 0, u32(0), u32(0), u32(1000), u32(6000)), sound, box("trak", ...edts, mdia)));
}

test("reads keyframe times from the MP4 index", () => {
  const k = parseMoov(moov());
  assert.ok(k);
  // Frames 1, 241, 481: 240 frames of 8, 8, 9 ms are 2000 ms.
  assert.deepEqual(k.keys, [0, 2, 4]);
  assert.ok(k.frame && Math.abs(k.frame - 1 / 120) < 0.0005, String(k.frame));
});

test("keyframes follow B-frame offsets and the edit list", () => {
  const k = parseMoov(moov({ ctts: 16, skip: 8 }));
  assert.ok(k);
  assert.deepEqual(k.keys.map((t) => +t.toFixed(3)), [0.008, 2.008, 4.008]);
});

test("a clip without a keyframe table has a keyframe at every frame", () => {
  assert.deepEqual(parseMoov(moov({ withStss: false }))?.keys, []);
});

test("not an index: nothing", () => {
  assert.equal(parseMoov(new Uint8Array([0, 0, 0, 8, 102, 114, 101, 101])), null);
});

test("nearest keyframe", () => {
  const keys = [0, 2, 4, 6];
  assert.equal(nearestKey(keys, 0.9), 0);
  assert.equal(nearestKey(keys, 1.1), 2);
  assert.equal(nearestKey(keys, 9), 6);
  assert.equal(nearestKey(keys, -1), 0);
  assert.equal(nearestKey([], 3), null);
});

// --- Ruler and zoom ---------------------------------------------------------

test("the ruler's labels stay readable at any zoom", () => {
  // A 50 s clip across 1000 px: 20 px a second, a label every 5 s.
  assert.deepEqual(rulerStep(20), { major: 5, minor: 1 });
  // Zoomed far in: tenths of a second.
  assert.equal(rulerStep(700).major, 0.1);
  // A long clip zoomed out.
  assert.equal(rulerStep(0.5).major, 300);
  for (const pps of [0.2, 1, 7, 33, 120, 240, 900]) {
    const { major, minor } = rulerStep(pps);
    assert.ok(major * pps >= 64 || major === 1800, `labels ${major * pps}px apart at ${pps}`);
    assert.ok(minor * pps >= 6, `ticks ${minor * pps}px apart at ${pps}`);
  }
});

test("time labels", () => {
  assert.equal(clock(65.25, 2), "1:05.25");
  assert.equal(clock(4), "0:04");
  assert.equal(clock(3725), "1:02:05");
  assert.equal(rulerLabel(4.5, 0.5), "0:04.5");
  assert.equal(rulerLabel(10, 5), "0:10");
});

test("zoom keeps the time under the pointer in place", () => {
  const v = zoomView({ start: 0, span: 50 }, 2, 40, 50);
  assert.equal(v.span, 25);
  // 40 s was 80% across; it still is.
  assert.ok(Math.abs((40 - v.start) / v.span - 0.8) < 1e-9);
  // Never past the clip, never closer than the minimum.
  assert.deepEqual(zoomView({ start: 0, span: 50 }, 1000, 49, 50, 2), { start: 48, span: 2 });
  assert.deepEqual(clampView({ start: -5, span: 80 }, 50), { start: 0, span: 50 });
});

test("the view follows the playhead only when it leaves", () => {
  const v = { start: 10, span: 10 };
  assert.equal(follow(v, 15, 50), v);
  assert.deepEqual(follow(v, 30, 50), { start: 29.2, span: 10 });
});
