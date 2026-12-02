import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { nearestKey } from "../lib/keyframes";
import type { View } from "../lib/timeline";

interface Thumb {
  t: number;
  img: HTMLCanvasElement;
}

/** Size each picture is kept at (CSS px tiles are ~100 wide; this stays sharp at 2x). */
const THUMB_W = 192;
const THUMB_H = 108;

/** 0, n/2, n/4, 3n/4 …: the strip fills evenly first, then gets finer. */
export function coarseToFine(n: number): number[] {
  const out: number[] = [];
  const seen = new Uint8Array(n);
  let step = 1;
  while (step * 2 < n) step *= 2;
  for (; step >= 1; step /= 2) {
    for (let i = 0; i < n; i += step) {
      if (!seen[i]) {
        seen[i] = 1;
        out.push(i);
      }
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolves true when `ev` fires, false after `ms`. */
function once(el: HTMLElement, ev: string, ms: number) {
  return new Promise<boolean>((res) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      el.removeEventListener(ev, fire);
      res(ok);
    };
    const fire = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    el.addEventListener(ev, fire);
  });
}

/**
 * Pictures from the clip along the timeline. They're grabbed by a second,
 * hidden player at the keyframes (one frame to decode each), in the
 * background, never while you're dragging, and drawn on one canvas, so
 * scrubbing never waits on them.
 */
export const Filmstrip = memo(function Filmstrip({
  src,
  times,
  dur,
  view,
  width,
  height,
  busy,
}: {
  src: string | undefined;
  /** When to take pictures (seconds), ascending. */
  times: number[];
  dur: number;
  view: View;
  width: number;
  height: number;
  /** True while the user drags: the picture grabbing waits. */
  busy: RefObject<boolean>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [thumbs, setThumbs] = useState<Thumb[]>([]);

  useEffect(() => {
    setThumbs([]);
    if (!src || !times.length) return;
    let alive = true;
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    v.src = src;
    const got: Thumb[] = [];
    const publish = () => alive && setThumbs([...got].sort((a, b) => a.t - b.t));
    void (async () => {
      // Let the main player load first: it's what you're looking at.
      await sleep(250);
      if (v.readyState < 2 && !(await once(v, "loadeddata", 10_000))) return;
      let since = 0;
      for (const i of coarseToFine(times.length)) {
        while (alive && busy.current) await sleep(150);
        if (!alive) return;
        v.currentTime = times[i] + 0.0005;
        if (!(await once(v, "seeked", 4000)) || !alive) continue;
        const c = document.createElement("canvas");
        c.width = THUMB_W;
        c.height = THUMB_H;
        const ctx = c.getContext("2d");
        if (!ctx) return;
        // Cover-crop anything that isn't 16:9.
        const vw = v.videoWidth || THUMB_W;
        const vh = v.videoHeight || THUMB_H;
        const scale = Math.max(THUMB_W / vw, THUMB_H / vh);
        const sw = THUMB_W / scale;
        const sh = THUMB_H / scale;
        ctx.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, THUMB_W, THUMB_H);
        got.push({ t: times[i], img: c });
        if (++since >= 4 || got.length < 4) {
          since = 0;
          publish();
        }
      }
      publish();
    })();
    return () => {
      alive = false;
      v.removeAttribute("src");
      v.load();
    };
  }, [src, times, busy]);

  useLayoutEffect(() => {
    const c = canvas.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx || width <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(width * dpr);
    const H = Math.round(height * dpr);
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (!thumbs.length || !(dur > 0) || !(view.span > 0)) return;
    const pps = width / view.span;
    const tw = (height * 16) / 9;
    const left = view.start * pps;
    const end = Math.min(dur, view.start + view.span) * pps;
    const ts = thumbs.map((x) => x.t);
    ctx.imageSmoothingQuality = "medium";
    for (let i = Math.floor(left / tw); i * tw < end; i++) {
      const x = i * tw - left;
      const centre = Math.min(dur, ((i + 0.5) * tw) / pps);
      const k = nearestKey(ts, centre);
      const th = k == null ? undefined : thumbs[ts.indexOf(k)];
      if (!th) continue;
      // The last tile stops at the end of the clip.
      const w = Math.min(tw, end - i * tw);
      if (w <= 0) break;
      ctx.drawImage(th.img, 0, 0, (THUMB_W * w) / tw, THUMB_H, x, 0, w, height);
      ctx.fillStyle = "rgba(0,0,0,0.35)";
      ctx.fillRect(x + w - 1, 0, 1, height);
    }
  }, [thumbs, view, width, height, dur]);

  return <canvas ref={canvas} className="tl-strip-canvas" style={{ width, height }} aria-hidden="true" />;
});
