/** Pure helpers for the editor timeline: ruler steps, time labels, the zoom window. */

/** Seconds between labelled ticks; the smallest that leaves room for a label. */
const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];

/** Labelled (major) and unlabelled (minor) tick spacing for a zoom level. */
export function rulerStep(pxPerSec: number, minLabelPx = 64): { major: number; minor: number } {
  const major = STEPS.find((s) => s * pxPerSec >= minLabelPx) ?? STEPS[STEPS.length - 1];
  // Split each label gap into 5 (or 2, or none) while ticks stay 6 px apart.
  const minor = [5, 4, 2, 1].map((n) => major / n).find((m) => m * pxPerSec >= 6) ?? major;
  return { major, minor };
}

/** "0:04", or "0:04.5" when the ruler is finer than a second. */
export function rulerLabel(t: number, step: number): string {
  const digits = step < 1 ? (step < 0.1 - 1e-9 ? 2 : 1) : 0;
  return clock(t, digits);
}

/** "m:ss" with `digits` decimals ("1:05.25"); hours when it needs them. */
export function clock(t: number, digits = 0): string {
  const f = 10 ** digits;
  const v = Math.max(0, Math.round(t * f) / f);
  const h = Math.floor(v / 3600);
  const m = Math.floor((v % 3600) / 60);
  const s = v % 60;
  const ss = s.toFixed(digits).padStart(digits ? digits + 3 : 2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** The visible part of the clip: `start` and `span` in seconds. */
export interface View {
  start: number;
  span: number;
}

/** Keeps a view inside the clip, at least `minSpan` long. */
export function clampView(v: View, dur: number, minSpan = 1): View {
  if (!(dur > 0)) return { start: 0, span: 1 };
  const span = Math.min(dur, Math.max(Math.min(minSpan, dur), v.span));
  const start = Math.max(0, Math.min(v.start, dur - span));
  return { start, span };
}

/** Zooms by `factor` (>1 = closer) keeping time `at` under the same spot. */
export function zoomView(v: View, factor: number, at: number, dur: number, minSpan = 1): View {
  const span = v.span / factor;
  const k = v.span > 0 ? (at - v.start) / v.span : 0.5;
  return clampView({ start: at - k * span, span }, dur, minSpan);
}

/** Moves a view so `t` is on screen (with a margin); the same view when it already is. */
export function follow(v: View, t: number, dur: number): View {
  if (t >= v.start && t <= v.start + v.span * 0.92) return v;
  return clampView({ start: t - v.span * 0.08, span: v.span }, dur);
}
