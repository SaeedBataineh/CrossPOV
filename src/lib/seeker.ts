import { nearestKey } from "./keyframes";

/** How long the pointer rests before a scrub lands on the exact frame. */
const SETTLE_MS = 90;
/** Slower than this (clip seconds per second) a keyframe scrub also tries exact frames. */
const SLOW = 2.5;
/** Skips this far apart (ms) count as one burst. */
const JUMP_REST_MS = 200;

/**
 * One <video>'s seeks, one at a time. Setting `currentTime` while a seek is
 * running cancels it: a fast drag (100+ pointer moves a second) used to
 * cancel every seek, and the picture froze until you let go. Here a new
 * target waits for the running seek and only the latest one is kept.
 */
class Lane {
  private pending: number | null = null;
  constructor(
    readonly v: HTMLVideoElement,
    private onIdle: () => void,
  ) {
    v.addEventListener("seeked", this.onSeeked);
  }
  dispose() {
    this.v.removeEventListener("seeked", this.onSeeked);
  }
  get busy() {
    return this.v.seeking || this.pending != null;
  }
  go(t: number) {
    if (this.v.seeking) {
      this.pending = t;
      return;
    }
    this.pending = null;
    if (Math.abs(this.v.currentTime - t) < 0.0005) {
      this.onIdle();
      return;
    }
    this.v.currentTime = t;
  }
  private onSeeked = () => {
    if (this.pending != null) {
      const p = this.pending;
      this.pending = null;
      this.go(p);
    } else this.onIdle();
  };
}

/**
 * Seeks the player without stalling it.
 *
 * With a scrub proxy (a copy of the clip, up to 1080p, where every frame is a
 * keyframe, see `scrub_proxy` in src-tauri), a drag shows the proxy over the
 * video: each of its seeks decodes a single frame, so it follows the pointer
 * frame by frame. The real video lands on the exact frame when you rest or
 * let go, and the proxy hides once it has (so pausing mid-drag is sharp too).
 *
 * Without one (still being made, or none), a drag jumps between keyframes of
 * the real video (one frame to decode, instant) and lands on the exact frame
 * when you stop: Chromium has no `fastSeek`.
 */
export class Seeker {
  /** Where the user asked to be; null once the video is there. */
  target: number | null = null;
  private keys: number[] = [];
  private lastKey: number | null = null;
  private settle = 0;
  private scrubbing = false;
  private lastT = 0;
  private lastAt = 0;
  private main: Lane;
  private proxy: Lane | null = null;
  private overlay: HTMLVideoElement | null = null;

  constructor(private v: HTMLVideoElement) {
    this.main = new Lane(v, () => this.mainIdle());
    v.addEventListener("play", this.hideProxy);
  }

  dispose() {
    clearTimeout(this.jumpTimer);
    this.main.dispose();
    this.proxy?.dispose();
    this.v.removeEventListener("play", this.hideProxy);
    clearTimeout(this.settle);
  }

  setKeyframes(keys: number[]) {
    this.keys = keys;
  }

  /** The proxy video laid over the real one (hidden until a drag), or null. */
  setProxy(el: HTMLVideoElement | null) {
    this.proxy?.dispose();
    this.overlay = el;
    this.proxy = el ? new Lane(el, () => {}) : null;
  }

  /** The position to show: where we're going, else where the video is. */
  get time(): number {
    return this.target ?? this.v.currentTime;
  }

  private clamp(t: number) {
    const d = Number.isFinite(this.v.duration) ? this.v.duration : Infinity;
    return Math.max(0, Math.min(t, d - 0.001));
  }

  private get proxyReady() {
    const o = this.overlay;
    return Boolean(o && this.proxy && o.readyState >= 2 && Number.isFinite(o.duration));
  }

  /** An exact seek (buttons, keys, the end of a drag). */
  seek(t: number) {
    clearTimeout(this.jumpTimer);
    clearTimeout(this.settle);
    this.settle = 0;
    this.scrubbing = false;
    this.lastKey = null;
    this.lastAt = 0;
    this.target = this.clamp(t);
    // Mid-drag the proxy is showing: keep it in step until the real frame is there.
    if (this.overlay?.classList.contains("on")) this.proxy?.go(this.target);
    this.main.go(this.target);
  }

  /** A seek while dragging: immediate, and exact once the pointer rests. */
  scrub(t: number) {
    t = this.clamp(t);
    this.target = t;
    this.scrubbing = true;
    clearTimeout(this.settle);
    this.settle = window.setTimeout(() => {
      this.settle = 0;
      this.lastKey = null;
      if (this.target != null) this.main.go(this.target);
    }, SETTLE_MS);

    if (this.proxyReady && this.v.paused) {
      this.overlay!.classList.add("on");
      this.proxy!.go(t);
      return;
    }

    // How fast the pointer moves through the clip (clip seconds per second).
    const at = performance.now();
    const speed = this.lastAt ? (Math.abs(t - this.lastT) / Math.max(1, at - this.lastAt)) * 1000 : 0;
    this.lastT = t;
    this.lastAt = at;
    const k = nearestKey(this.keys, t);
    if (k == null) return this.main.go(t);
    if (k !== this.lastKey) {
      // A new keyframe: one frame to decode, so it shows almost at once.
      this.lastKey = k;
      this.main.go(k + 0.0005);
    } else if (!this.main.busy && speed < SLOW) {
      // Slowly, inside one keyframe's stretch, decoder free: the exact frame.
      this.main.go(t);
    }
  }

  /**
   * A skip (±5 s, arrow keys, held down or clicked fast): shown at once like
   * a scrub, landing exactly once the skips stop. Playing, it's a plain seek.
   */
  jump(t: number) {
    if (!this.v.paused) return this.seek(t);
    this.scrub(t);
    clearTimeout(this.jumpTimer);
    this.jumpTimer = window.setTimeout(() => this.end(), JUMP_REST_MS);
  }
  private jumpTimer = 0;

  /** Lands exactly where a scrub got to. */
  end() {
    if (this.scrubbing && this.target != null) this.seek(this.target);
  }

  /** The real video shows the frame the user asked for. */
  private there() {
    return this.target == null || Math.abs(this.v.currentTime - this.target) < 0.02;
  }

  private mainIdle() {
    if (this.settle || this.main.busy || !this.there()) return;
    // Arrived. After a drag the video's own time shows again; mid-drag (the
    // pointer resting) the target stays, as the drag isn't over.
    if (!this.scrubbing) this.target = null;
    // Swap the proxy for the real frame once it's painted: at the end of a
    // drag, and whenever the pointer rests mid-drag, unless it moved on.
    if (this.overlay?.classList.contains("on")) {
      const hide = () => !this.settle && !this.main.busy && this.there() && this.hideProxy();
      if ("requestVideoFrameCallback" in this.v) this.v.requestVideoFrameCallback(() => requestAnimationFrame(hide));
      // A seek to where it already was paints nothing new.
      setTimeout(hide, 120);
    }
  }

  private hideProxy = () => {
    this.overlay?.classList.remove("on");
  };
}
