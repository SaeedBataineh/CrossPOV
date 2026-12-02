/**
 * Where a clip's keyframes are, read from its MP4 index (the "moov" box).
 *
 * Why: a seek to an exact frame makes the decoder start at the keyframe
 * before it and decode every frame up to it. CrossPOV clips are HEVC at up to
 * 120 fps with a keyframe every 2 s, so one exact seek can mean ~240 frames of
 * decoding. While you drag the playhead the player shows the nearest keyframe
 * (one frame to decode, instant) and only lands on the exact frame once you
 * stop: Chromium has no `fastSeek`, so this is how scrubbing stays fluid.
 */

export interface KeyframeIndex {
  /** Presentation times of the keyframes, in seconds, ascending. */
  keys: number[];
  /** Length of one frame in seconds (for frame stepping), if known. */
  frame: number | null;
}

interface Box {
  type: string;
  /** Start of the box's contents (after its header), relative to the view. */
  body: number;
  /** End of the box, relative to the view. */
  end: number;
}

/** The boxes directly inside `[from, to)` of `d`. */
function boxes(d: DataView, from: number, to: number): Box[] {
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = d.getUint32(at);
    const type = String.fromCharCode(d.getUint8(at + 4), d.getUint8(at + 5), d.getUint8(at + 6), d.getUint8(at + 7));
    let head = 8;
    if (size === 1) {
      if (at + 16 > to) break;
      size = Number(d.getBigUint64(at + 8));
      head = 16;
    } else if (size === 0) size = to - at;
    if (size < head) break;
    out.push({ type, body: at + head, end: Math.min(at + size, to) });
    at += size;
  }
  return out;
}

const child = (d: DataView, b: Box, type: string) => boxes(d, b.body, b.end).find((c) => c.type === type);

/** Keyframe times from the bytes of a whole "moov" box (header included). */
export function parseMoov(buf: ArrayBuffer | Uint8Array): KeyframeIndex | null {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = boxes(d, 0, d.byteLength).find((b) => b.type === "moov");
  if (!moov) return null;

  let movieScale = 1000;
  const mvhd = child(d, moov, "mvhd");
  if (mvhd) movieScale = d.getUint32(mvhd.body + (d.getUint8(mvhd.body) === 1 ? 20 : 12)) || 1000;

  for (const trak of boxes(d, moov.body, moov.end).filter((b) => b.type === "trak")) {
    const mdia = child(d, trak, "mdia");
    const hdlr = mdia && child(d, mdia, "hdlr");
    if (!mdia || !hdlr || d.getUint32(hdlr.body + 8) !== 0x76696465 /* "vide" */) continue;
    const mdhd = child(d, mdia, "mdhd");
    const stbl = (() => {
      const minf = child(d, mdia, "minf");
      return minf && child(d, minf, "stbl");
    })();
    if (!mdhd || !stbl) return null;
    const scale = d.getUint32(mdhd.body + (d.getUint8(mdhd.body) === 1 ? 20 : 12));
    if (!scale) return null;

    // Decode-time deltas, run-length coded.
    const stts = child(d, stbl, "stts");
    if (!stts) return null;
    const runs: [number, number][] = [];
    for (let i = 0, n = d.getUint32(stts.body + 4); i < n; i++) runs.push([d.getUint32(stts.body + 8 + i * 8), d.getUint32(stts.body + 12 + i * 8)]);
    // The average delta is the frame length (120 fps in a 1/1000 timescale alternates 8 and 9).
    const count = runs.reduce((n, [c]) => n + c, 0);
    const total = runs.reduce((n, [c, delta]) => n + c * delta, 0);
    const frame = count && total ? total / count / scale : null;

    // Composition offsets (B-frames show later than they decode).
    const ctts = child(d, stbl, "ctts");
    const cruns: [number, number][] = [];
    if (ctts) for (let i = 0, n = d.getUint32(ctts.body + 4); i < n; i++) cruns.push([d.getUint32(ctts.body + 8 + i * 8), d.getInt32(ctts.body + 12 + i * 8)]);

    // The edit list moves the whole track: empty edits delay it, a media time skips its start.
    let shift = 0;
    const edts = child(d, trak, "edts");
    const elst = edts && child(d, edts, "elst");
    if (elst) {
      const v1 = d.getUint8(elst.body) === 1;
      const n = d.getUint32(elst.body + 4);
      for (let i = 0, at = elst.body + 8; i < n; i++, at += v1 ? 20 : 12) {
        const dur = v1 ? Number(d.getBigUint64(at)) : d.getUint32(at);
        const mediaTime = v1 ? Number(d.getBigInt64(at + 8)) : d.getInt32(at + 4);
        if (mediaTime === -1) shift += dur / movieScale;
        else {
          shift -= mediaTime / scale;
          break;
        }
      }
    }

    // Sync samples (1-based numbers). No table: every frame is a keyframe.
    const stss = child(d, stbl, "stss");
    if (!stss) return { keys: [], frame };
    const sync: number[] = [];
    for (let i = 0, n = d.getUint32(stss.body + 4); i < n; i++) sync.push(d.getUint32(stss.body + 8 + i * 4));
    sync.sort((a, b) => a - b);

    const keys: number[] = [];
    let sample = 1; // first sample of the current stts run
    let dts = 0; // its decode time
    let r = 0;
    let cr = 0;
    let cSample = 1; // first sample of the current ctts run
    for (const s of sync) {
      while (r < runs.length && sample + runs[r][0] <= s) {
        sample += runs[r][0];
        dts += runs[r][0] * runs[r][1];
        r++;
      }
      const at = dts + (r < runs.length ? (s - sample) * runs[r][1] : 0);
      while (cr < cruns.length && cSample + cruns[cr][0] <= s) cSample += cruns[cr++][0];
      const offset = cr < cruns.length ? cruns[cr][1] : 0;
      keys.push(Math.max(0, (at + offset) / scale + shift));
    }
    keys.sort((a, b) => a - b);
    return { keys, frame };
  }
  return null;
}

/** Reads `count` bytes at `at` with a range request; null if the server sends anything else. */
async function readRange(url: string, at: number, count: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  const res = await fetch(url, { headers: { Range: `bytes=${at}-${at + count - 1}` }, signal, cache: "no-store" });
  if (res.status !== 206) {
    // A server that ignores ranges would send the whole clip: stop at once.
    void res.body?.cancel();
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * The keyframes of the MP4 at `url`, read with a few small range requests
 * (the index is near the start of CrossPOV's clips; elsewhere it's found by
 * hopping box to box). Null when it can't be read.
 */
export async function loadKeyframes(url: string, signal?: AbortSignal): Promise<KeyframeIndex | null> {
  try {
    const FIRST = 256 * 1024;
    let head: Uint8Array | null = await readRange(url, 0, FIRST, signal);
    if (!head) return null;
    let base = 0;
    for (let hops = 0; hops < 64; hops++) {
      const d: DataView = new DataView(head.buffer, head.byteOffset, head.byteLength);
      if (head.byteLength < 8) return null;
      let size: number = d.getUint32(0);
      const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
      if (size === 1) {
        if (head.byteLength < 16) return null;
        size = Number(d.getBigUint64(8));
      }
      if (size < 8) return null;
      if (type === "moov") {
        if (size > 64 * 1024 * 1024) return null;
        const moov = size <= head.byteLength ? head.subarray(0, size) : await readRange(url, base, size, signal);
        return moov ? parseMoov(moov) : null;
      }
      // The next box: inside what we have, or one more small read.
      base += size;
      head = size + 16 <= head.byteLength ? head.subarray(size) : await readRange(url, base, 64 * 1024, signal);
      if (!head) return null;
    }
  } catch {
    /* aborted, refused (CSP) or unreadable: scrub without keyframes */
  }
  return null;
}

/** The keyframe nearest to `t` (binary search), or null without any. */
export function nearestKey(keys: number[], t: number): number | null {
  if (!keys.length) return null;
  let lo = 0;
  let hi = keys.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  // keys[lo] is the first >= t; the one before may be closer.
  return lo > 0 && t - keys[lo - 1] < keys[lo] - t ? keys[lo - 1] : keys[lo];
}
