import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent, type RefObject } from "react";
import { Filmstrip } from "./Filmstrip";
import {
  BookmarkSimple,
  Check,
  CornersIn,
  CornersOut,
  Keyboard,
  Pause,
  Play,
  Scissors,
  SpeakerHigh,
  SpeakerLow,
  SpeakerSlash,
} from "@phosphor-icons/react";
import { loadKeyframes, type KeyframeIndex } from "../lib/keyframes";
import { Seeker } from "../lib/seeker";
import { clampView, clock, follow, rulerLabel, rulerStep, zoomView, type View } from "../lib/timeline";
import { toggleBookmark, useBookmarks } from "../lib/bookmarks";

/** A start and end in seconds. */
export interface Range {
  start: number;
  end: number;
}

const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
/** Shortest cut, in seconds. */
const MIN_CUT = 0.5;
/** Timeline sizes (CSS px). */
const RULER_H = 22;
const LANE_H = 12;
const STRIP_H = 46;
/** The sound under the pictures. */
const WAVE_H = 22;
/** Pictures along the strip at most (one per keyframe up to this). */
const MAX_THUMBS = 150;
/** Closest zoom: this many px per second. */
const MAX_PX_PER_SEC = 240;

/** "1:05.3": seconds with a tenth, for trim points. */
export const fine = (t: number) => clock(t, 1);

const SHORTCUTS: [string, string][] = [
  ["Space / K", "Play or pause"],
  ["← / →", "Back / forward 5 s"],
  ["Shift + ← / →", "Back / forward 1 s"],
  [", / .", "One frame back / forward"],
  ["J / L", "Back / forward 10 s"],
  ["↑ / ↓", "Previous / next marker"],
  ["I / O", "Trim: start / end here"],
  ["Home / End", "Start / end (of the trim)"],
  ["B", "Bookmark this moment"],
  ["+ / −", "Zoom the timeline"],
  ["M · F", "Mute · fullscreen"],
  ["< / >", "Slower / faster"],
  ["Enter", "Save the trim"],
  ["[ / ]", "Previous / next clip"],
  ["Esc", "Undo the trim · back"],
];

/**
 * CrossPOV's own player controls for a <video>: a toolbar, and an editor
 * timeline (ruler, pictures from the clip, the fights and your bookmarks,
 * the part to keep while cutting, a precise playhead). Smooth to scrub:
 * seeks go through `Seeker` (one at a time, keyframes while dragging) and the
 * playhead moves without re-rendering anything.
 */
export function PlayerControls({
  video,
  box,
  src,
  proxySrc,
  fallbackDuration,
  marks,
  bookmarkKey,
  trim,
  onTrim,
  canTrim,
  peaks,
  onSave,
  saving,
  onKeyframes,
}: {
  video: RefObject<HTMLVideoElement | null>;
  /** What goes fullscreen. */
  box: RefObject<HTMLElement | null>;
  /** The video's address: for the keyframe index and the filmstrip. */
  src?: string;
  /** A copy (up to 1080p) where every frame is a keyframe, shown while dragging (see `scrubProxy`). */
  proxySrc?: string | null;
  fallbackDuration: number;
  marks: number[];
  /** Where this clip's bookmarks are kept (its path); none without. */
  bookmarkKey?: string;
  /** The part to keep while cutting; null when not cutting. */
  trim: Range | null;
  onTrim?: (r: Range | null) => void;
  canTrim?: boolean;
  /** The clip's sound, loudest sample per slice (0..1) across the whole clip; none: no waveform. */
  peaks?: number[] | null;
  /** Saves the trim (shown while trimming). */
  onSave?: () => void;
  /** What's happening while a save runs. */
  saving?: string | null;
  /** The clip's keyframes, once known (a trim starting on one can be copied without re-encoding). */
  onKeyframes?: (keys: number[]) => void;
}) {
  const [dur, setDur] = useState(fallbackDuration > 0 ? fallbackDuration : 0);
  const [paused, setPaused] = useState(true);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [width, setWidth] = useState(0);
  const [view, setView] = useState<View>({ start: 0, span: Math.max(dur, 1) });
  const [kf, setKf] = useState<KeyframeIndex | null>(null);
  const [dragging, setDragging] = useState<null | "seek" | "start" | "end" | "scroll">(null);
  const [help, setHelp] = useState(false);
  /** Fullscreen: a plain player (a seek bar and the basics), no editing. */
  const [fs, setFs] = useState(false);
  /** Fullscreen and playing with the mouse still: the controls fade out. */
  const [idle, setIdle] = useState(false);
  const fsRef = useRef(false);
  fsRef.current = fs;
  const fsFill = useRef<HTMLDivElement>(null);
  const fsTime = useRef<HTMLSpanElement>(null);
  const fsSeek = useRef<HTMLDivElement>(null);
  const fsDrag = useRef(false);
  const bookmarks = useBookmarks(bookmarkKey);

  const area = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLCanvasElement>(null);
  const wave = useRef<HTMLCanvasElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const headTip = useRef<HTMLSpanElement>(null);
  const hover = useRef<HTMLDivElement>(null);
  const hoverTip = useRef<HTMLSpanElement>(null);
  const nowText = useRef<HTMLSpanElement>(null);
  const seeker = useRef<Seeker | null>(null);
  /** True while dragging (the filmstrip waits). */
  const busy = useRef(false);
  const drag = useRef<null | "seek" | "start" | "end" | "scroll">(null);
  const dragFrom = useRef({ x: 0, start: 0 });
  const wasPlaying = useRef(false);
  const draft = useRef<Range | null>(null);
  const draftFrame = useRef(0);

  const trimRef = useRef(trim);
  trimRef.current = draft.current ?? trim;
  const viewRef = useRef(view);
  viewRef.current = view;
  const widthRef = useRef(width);
  widthRef.current = width;
  const durRef = useRef(dur);
  durRef.current = dur;
  const onTrimRef = useRef(onTrim);
  onTrimRef.current = onTrim;

  const zoomed = dur > 0 && view.span < dur - 1e-6;

  // The seeker, for this video element.
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const s = new Seeker(v);
    seeker.current = s;
    return () => {
      s.dispose();
      if (seeker.current === s) seeker.current = null;
    };
  }, [video]);

  // Keyframes, for fast scrubbing and the filmstrip.
  useEffect(() => {
    setKf(null);
    if (!src) return;
    const ac = new AbortController();
    void loadKeyframes(src, ac.signal).then((k) => !ac.signal.aborted && setKf(k));
    return () => ac.abort();
  }, [src]);
  useEffect(() => seeker.current?.setKeyframes(kf?.keys ?? []), [kf]);
  const onKeyframesRef = useRef(onKeyframes);
  onKeyframesRef.current = onKeyframes;
  useEffect(() => {
    onKeyframesRef.current?.(kf?.keys ?? []);
  }, [kf]);

  // The scrub proxy: laid over the video, shown only while dragging.
  useEffect(() => {
    const v = video.current;
    const s = seeker.current;
    if (!v || !s || !proxySrc || !v.parentElement) return;
    const p = document.createElement("video");
    p.className = "scrub-proxy";
    p.muted = true;
    p.preload = "auto";
    p.playsInline = true;
    p.setAttribute("aria-hidden", "true");
    p.src = proxySrc;
    v.after(p);
    s.setProxy(p);
    return () => {
      s.setProxy(null);
      p.removeAttribute("src");
      p.load();
      p.remove();
    };
  }, [video, proxySrc]);

  // Follow the video's state (not its time: the playhead loop below does that).
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const sync = () => {
      setPaused(v.paused);
      setRate(v.playbackRate);
      setVolume(v.volume);
      setMuted(v.muted);
      if (Number.isFinite(v.duration) && v.duration > 0) setDur(v.duration);
    };
    const events = ["play", "pause", "ratechange", "volumechange", "loadedmetadata", "durationchange"];
    events.forEach((e) => v.addEventListener(e, sync));
    sync();
    return () => events.forEach((e) => v.removeEventListener(e, sync));
  }, [video]);

  // A new length shows the whole clip again.
  useEffect(() => setView({ start: 0, span: Math.max(dur, 1) }), [dur]);

  // The timeline's width.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    ro.observe(el);
    setWidth(Math.round(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);

  const xOf = useCallback((t: number, v: View = viewRef.current, w = widthRef.current) => ((t - v.start) / (v.span || 1)) * w, []);

  /** While cutting, the playhead stays inside the part to keep. */
  const inCut = useCallback((t: number) => {
    const r = trimRef.current;
    return r ? Math.max(r.start, Math.min(t, r.end)) : t;
  }, []);

  /** Puts the playhead and the time readouts at `t`, straight on the DOM. */
  const place = useCallback(
    (t: number) => {
      let x = xOf(t);
      // While cutting, the 2px line sits just inside the cut, flush against a handle at either edge.
      const r = trimRef.current;
      if (r) x = Math.max(xOf(r.start) + 1, Math.min(x, xOf(r.end) - 1));
      const h = head.current;
      if (h) {
        h.style.transform = `translateX(${x}px)`;
        h.style.visibility = x < -1 || x > widthRef.current + 1 ? "hidden" : "visible";
      }
      const label = clock(t, 2);
      if (headTip.current) headTip.current.textContent = label;
      if (nowText.current) nowText.current.textContent = label;
      const d = durRef.current;
      if (fsFill.current) fsFill.current.style.width = `${d > 0 ? Math.max(0, Math.min(100, (t / d) * 100)) : 0}%`;
      if (fsTime.current) fsTime.current.textContent = `${clock(t)} / ${clock(d)}`;
      fsSeek.current?.setAttribute("aria-valuenow", String(Math.round(t)));
      area.current?.setAttribute("aria-valuenow", String(Math.round(t)));
      area.current?.setAttribute("aria-valuetext", `${clock(t)} of ${clock(durRef.current)}`);
    },
    [xOf],
  );

  // The playhead: every frame, from the seeker's target or the video's time.
  useEffect(() => {
    let raf = 0;
    let shown = -1;
    let prev = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const v = video.current;
      if (!v) return;
      const now = v.currentTime;
      // While cutting, playback stops at the end of the part to keep.
      const r = trimRef.current;
      if (r && !v.paused && prev < r.end && now >= r.end) v.pause();
      prev = now;
      const t = inCut(seeker.current?.time ?? now);
      if (!v.paused && !drag.current) {
        const vw = viewRef.current;
        const next = follow(vw, t, durRef.current);
        if (next !== vw) setView(next);
      }
      if (t !== shown) {
        shown = t;
        place(t);
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [video, place, inCut]);

  // Re-place it when the view moves.
  useLayoutEffect(() => {
    const v = video.current;
    if (v) place(inCut(seeker.current?.time ?? v.currentTime));
  }, [view, width, dur, place, video, inCut, trim, fs]);

  // The ruler: ticks that fit the zoom.
  useLayoutEffect(() => {
    const c = ruler.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx || width <= 0 || !(dur > 0)) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(width * dpr);
    c.height = Math.round(RULER_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, RULER_H);
    const pps = width / view.span;
    const { major, minor } = rulerStep(pps);
    const from = Math.floor(view.start / minor) * minor;
    const to = Math.min(dur, view.start + view.span);
    const styles = getComputedStyle(c);
    ctx.font = `500 10.5px ${styles.fontFamily}`;
    ctx.textBaseline = "top";
    for (let i = 0, t = from; t <= to + 1e-9; i++, t = from + i * minor) {
      const x = Math.round((t - view.start) * pps) + 0.5;
      if (x < -40) continue;
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      ctx.fillStyle = isMajor ? "rgba(255,255,255,0.32)" : "rgba(255,255,255,0.14)";
      ctx.fillRect(x - 0.5, isMajor ? RULER_H - 8 : RULER_H - 4, 1, isMajor ? 8 : 4);
      if (isMajor) {
        ctx.fillStyle = "#85858e";
        const label = rulerLabel(t, major);
        const w = ctx.measureText(label).width;
        // Keep the first and last labels inside the ruler.
        ctx.fillText(label, Math.max(0, Math.min(width - w, x - w / 2)), 2);
      }
    }
  }, [view, width, dur]);

  // The waveform: the clip's sound under the pictures, dimmed outside a trim.
  useLayoutEffect(() => {
    const c = wave.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx || width <= 0 || !(dur > 0) || !peaks?.length) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(width * dpr);
    c.height = Math.round(WAVE_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, WAVE_H);
    const mid = WAVE_H / 2;
    const r = trim;
    for (let x = 0; x < width; x += 2) {
      const t0 = view.start + (x / width) * view.span;
      const t1 = view.start + ((x + 2) / width) * view.span;
      const a = Math.max(0, Math.floor((t0 / dur) * peaks.length));
      const b = Math.min(peaks.length, Math.max(a + 1, Math.ceil((t1 / dur) * peaks.length)));
      let v = 0;
      for (let i = a; i < b; i++) v = Math.max(v, peaks[i]);
      const h = Math.max(1, Math.sqrt(v) * (WAVE_H - 2));
      const t = (t0 + t1) / 2;
      const kept = !r || (t >= r.start && t <= r.end);
      ctx.fillStyle = r ? (kept ? "#7cc1ff" : "rgba(255,255,255,0.12)") : "rgba(212,212,216,0.55)";
      ctx.fillRect(x, mid - h / 2, 1.5, h);
    }
  }, [peaks, view, width, dur, trim]);

  // --- Actions --------------------------------------------------------------

  const now = useCallback(() => seeker.current?.time ?? video.current?.currentTime ?? 0, [video]);
  const seek = useCallback(
    (t: number) => {
      const s = seeker.current;
      const d = durRef.current;
      const to = Math.max(0, Math.min(inCut(t), d > 0 ? d - 0.001 : t));
      if (s) s.seek(to);
      else if (video.current) video.current.currentTime = to;
      // Keep the playhead on screen when zoomed.
      setView((v) => follow(v, to, d));
    },
    [video, inCut],
  );
  // A new cut that leaves the playhead outside it pulls the playhead in.
  useEffect(() => {
    if (!trim || drag.current) return;
    const t = seeker.current?.time ?? video.current?.currentTime;
    if (t != null && (t < trim.start || t > trim.end)) seek(t);
  }, [trim, seek, video]);
  /** Skips: instant on screen, exact once they stop (see Seeker.jump). */
  const jump = useCallback(
    (t: number) => {
      const s = seeker.current;
      const d = durRef.current;
      const to = Math.max(0, Math.min(inCut(t), d > 0 ? d - 0.001 : t));
      if (s) s.jump(to);
      else if (video.current) video.current.currentTime = to;
      setView((v) => follow(v, to, d));
    },
    [video, inCut],
  );
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) {
      const r = trimRef.current;
      // Playing from the end of the cut starts it over.
      if (r && (now() >= r.end - 0.05 || now() < r.start)) seek(r.start);
      void v.play().catch(() => {});
    } else v.pause();
  }, [video, now, seek]);
  const step = useCallback(
    (frames: number) => {
      const v = video.current;
      if (!v) return;
      v.pause();
      seek(now() + frames * (kf?.frame ?? 1 / 60));
    },
    [video, now, seek, kf],
  );
  const fullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void box.current?.requestFullscreen?.();
  }, [box]);

  // Entering fullscreen ends cutting: fullscreen only plays.
  useEffect(() => {
    const change = () => {
      const on = Boolean(box.current) && document.fullscreenElement === box.current;
      setFs(on);
      if (on) {
        setHelp(false);
        onTrimRef.current?.(null);
      }
    };
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, [box]);

  // Fullscreen: the controls and the pointer hide after 2.5 s still while playing.
  useEffect(() => {
    const el = box.current;
    if (!fs || !el) {
      setIdle(false);
      return;
    }
    let t = 0;
    const wake = () => {
      setIdle(false);
      clearTimeout(t);
      t = window.setTimeout(() => {
        if (!video.current?.paused && !fsDrag.current) setIdle(true);
      }, 2500);
    };
    wake();
    const events = ["pointermove", "pointerdown", "keydown"] as const;
    events.forEach((e) => (e === "keydown" ? window : el).addEventListener(e, wake));
    video.current?.addEventListener("pause", wake);
    video.current?.addEventListener("play", wake);
    const v = video.current;
    return () => {
      clearTimeout(t);
      events.forEach((e) => (e === "keydown" ? window : el).removeEventListener(e, wake));
      v?.removeEventListener("pause", wake);
      v?.removeEventListener("play", wake);
    };
  }, [fs, box, video]);
  useEffect(() => {
    box.current?.classList.toggle("fs-idle", fs && idle);
  }, [fs, idle, box]);

  /** Starts cutting around the fights, else the whole clip. */
  const startCut = useCallback((): Range | null => {
    const d = durRef.current;
    if (!onTrimRef.current || !(d > 0)) return null;
    const first = marks.length ? Math.min(...marks) : 0;
    const last = marks.length ? Math.max(...marks) : d;
    const r = marks.length ? { start: Math.max(0, first - 5), end: Math.min(d, last + 5) } : { start: 0, end: d };
    onTrimRef.current(r);
    trimRef.current = r;
    return r;
  }, [marks]);

  const setStart = useCallback((t: number) => {
    const r = trimRef.current ?? { start: 0, end: durRef.current };
    onTrimRef.current?.({ start: Math.max(0, Math.min(t, r.end - MIN_CUT)), end: r.end });
  }, []);
  const setEnd = useCallback((t: number) => {
    const r = trimRef.current ?? { start: 0, end: durRef.current };
    onTrimRef.current?.({ start: r.start, end: Math.min(durRef.current, Math.max(t, r.start + MIN_CUT)) });
  }, []);

  const zoomBy = useCallback(
    (factor: number, at?: number) => setView((v) => zoomView(v, factor, at ?? now(), durRef.current, Math.max(0.5, widthRef.current / MAX_PX_PER_SEC))),
    [now],
  );

  const markers = useMemo(() => [...marks, ...bookmarks].sort((a, b) => a - b), [marks, bookmarks]);
  const jumpMarker = useCallback(
    (dir: 1 | -1) => {
      const t = now();
      const m = dir > 0 ? markers.find((x) => x > t + 0.05) : [...markers].reverse().find((x) => x < t - 0.05);
      if (m != null) seek(m);
    },
    [markers, now, seek],
  );
  const bookmark = useCallback(() => {
    if (bookmarkKey) toggleBookmark(bookmarkKey, now());
  }, [bookmarkKey, now]);

  // Keyboard shortcuts, unless you're typing somewhere.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (e.defaultPrevented || el?.closest("input, textarea, select, [contenteditable='true'], [role='listbox']") || e.ctrlKey || e.metaKey || e.altKey) return;
      const v = video.current;
      if (!v) return;
      const k = e.key.toLowerCase();
      const cutting = Boolean(trimRef.current);
      const act: Record<string, () => void> = {
        " ": toggle,
        k: toggle,
        j: () => jump(now() - 10),
        l: () => jump(now() + 10),
        arrowleft: () => jump(now() - (e.shiftKey ? 1 : 5)),
        arrowright: () => jump(now() + (e.shiftKey ? 1 : 5)),
        ",": () => step(-1),
        ".": () => step(1),
        arrowup: () => jumpMarker(-1),
        arrowdown: () => jumpMarker(1),
        home: () => seek(trimRef.current?.start ?? 0),
        end: () => seek(trimRef.current ? trimRef.current.end - 0.01 : durRef.current),
        f: fullscreen,
        m: () => (v.muted = !v.muted),
        b: bookmark,
        "+": () => zoomBy(1.6),
        "=": () => zoomBy(1.6),
        "-": () => zoomBy(1 / 1.6),
        "<": () => {
          const i = SPEEDS.findIndex((x) => x >= v.playbackRate);
          v.playbackRate = SPEEDS[Math.max(0, (i < 0 ? SPEEDS.length : i) - 1)];
        },
        ">": () => {
          const i = SPEEDS.findIndex((x) => x > v.playbackRate);
          v.playbackRate = SPEEDS[i < 0 ? SPEEDS.length - 1 : i];
        },
        i: () => {
          if (!canTrim || !onTrimRef.current) return;
          if (!cutting) startCut();
          setStart(now());
        },
        o: () => {
          if (!canTrim || !onTrimRef.current) return;
          if (!cutting) startCut();
          setEnd(now());
        },
        escape: () => (help ? setHelp(false) : onTrimRef.current?.(null)),
      };
      if (k === "escape" && !cutting && !help) return; // Not cutting: Escape is the viewer's (back).
      if (k === "b" && !bookmarkKey) return;
      // Fullscreen is for watching: no cutting, bookmarks or timeline zoom.
      if (fsRef.current && ["i", "o", "b", "+", "=", "-"].includes(k)) return;
      const f = act[k];
      if (!f) return;
      // Space only plays/pauses: preventDefault also stops a focused button
      // from clicking and the page from scrolling.
      e.preventDefault();
      if (!e.repeat || k !== " ") f();
    };
    // A focused button clicks on Space's keyup; Space is the player's here.
    const up = (e: KeyboardEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (e.key === " " && !el?.closest("input, textarea, select, [contenteditable='true'], [role='listbox']")) e.preventDefault();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", up, true);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", up, true);
    };
  }, [video, toggle, seek, jump, now, step, jumpMarker, fullscreen, bookmark, zoomBy, canTrim, startCut, setStart, setEnd, help, bookmarkKey]);

  // Wheel: Ctrl+wheel zooms at the pointer; the wheel pans while zoomed.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const r = el.getBoundingClientRect();
      const v = viewRef.current;
      const d = durRef.current;
      if (!(d > 0)) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const at = v.start + ((e.clientX - r.left) / r.width) * v.span;
        zoomBy(Math.exp(-e.deltaY * 0.0025), at);
      } else if (v.span < d - 1e-6) {
        e.preventDefault();
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        setView(clampView({ start: v.start + (delta / r.width) * v.span, span: v.span }, d));
      }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [zoomBy]);

  // --- Pointer: scrub, drag the cut's ends, pan ------------------------------

  const timeAt = (clientX: number) => {
    const r = area.current?.getBoundingClientRect();
    const v = viewRef.current;
    if (!r || !r.width) return 0;
    return Math.max(0, Math.min(durRef.current, v.start + ((clientX - r.left) / r.width) * v.span));
  };

  const commitDraft = () => {
    cancelAnimationFrame(draftFrame.current);
    draftFrame.current = 0;
    if (draft.current) onTrimRef.current?.(draft.current);
  };

  const down = (what: "seek" | "start" | "end" | "scroll") => (e: RPointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const v = video.current;
    drag.current = what;
    busy.current = true;
    setDragging(what);
    dragFrom.current = { x: e.clientX, start: viewRef.current.start };
    if (what === "scroll") {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      return;
    }
    wasPlaying.current = Boolean(v && !v.paused && what === "seek");
    v?.pause();
    if ((what === "start" || what === "end") && !trimRef.current) {
      const d = durRef.current;
      onTrimRef.current?.({ start: 0, end: d });
      trimRef.current = { start: 0, end: d };
    }
    area.current?.setPointerCapture(e.pointerId);
    move(e);
  };

  const move = (e: RPointerEvent) => {
    const what = drag.current;
    if (!what) {
      // Hover: a faint line and the time under the pointer.
      const h = hover.current;
      if (h && area.current) {
        const t = timeAt(e.clientX);
        h.style.transform = `translateX(${xOf(t)}px)`;
        h.classList.add("on");
        if (hoverTip.current) hoverTip.current.textContent = clock(t, 2);
      }
      return;
    }
    if (what === "scroll") {
      const d = durRef.current;
      const v = viewRef.current;
      const dx = e.clientX - dragFrom.current.x;
      setView(clampView({ start: dragFrom.current.start + (dx / (widthRef.current || 1)) * d, span: v.span }, d));
      return;
    }
    hover.current?.classList.remove("on");
    const t = timeAt(e.clientX);
    // Dragging past the edge while zoomed pans.
    const r = area.current?.getBoundingClientRect();
    if (r && zoomedRef.current) {
      const v = viewRef.current;
      const edge = e.clientX < r.left + 12 ? -1 : e.clientX > r.right - 12 ? 1 : 0;
      if (edge) setView(clampView({ start: v.start + edge * v.span * 0.03, span: v.span }, durRef.current));
    }
    const s = seeker.current;
    if (what === "seek") {
      s?.scrub(inCut(t));
      return;
    }
    const cur = trimRef.current ?? { start: 0, end: durRef.current };
    const next =
      what === "start"
        ? { start: Math.max(0, Math.min(t, cur.end - MIN_CUT)), end: cur.end }
        : { start: cur.start, end: Math.min(durRef.current, Math.max(t, cur.start + MIN_CUT)) };
    draft.current = next;
    trimRef.current = next;
    s?.scrub(what === "start" ? next.start : next.end);
    // The page hears about the new cut at most once a frame.
    if (!draftFrame.current) draftFrame.current = requestAnimationFrame(() => {
      draftFrame.current = 0;
      if (draft.current) onTrimRef.current?.(draft.current);
    });
  };

  const up = () => {
    const what = drag.current;
    if (!what) return;
    drag.current = null;
    busy.current = false;
    setDragging(null);
    if (what === "scroll") return;
    // Land exactly where the drag ended.
    const s = seeker.current;
    if (s?.target != null) s.seek(s.target);
    commitDraft();
    draft.current = null;
    if (wasPlaying.current) void video.current?.play().catch(() => {});
    wasPlaying.current = false;
  };

  const zoomedRef = useRef(zoomed);
  zoomedRef.current = zoomed;

  // --- Fullscreen seek bar ---------------------------------------------------

  const fsTimeAt = (clientX: number) => {
    const r = fsSeek.current?.getBoundingClientRect();
    if (!r || !r.width) return 0;
    return Math.max(0, Math.min(durRef.current, ((clientX - r.left) / r.width) * durRef.current));
  };
  const fsDown = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const v = video.current;
    fsDrag.current = true;
    busy.current = true;
    setDragging("seek");
    wasPlaying.current = Boolean(v && !v.paused);
    v?.pause();
    fsSeek.current?.setPointerCapture(e.pointerId);
    seeker.current?.scrub(fsTimeAt(e.clientX));
  };
  const fsMove = (e: RPointerEvent) => {
    if (fsDrag.current) seeker.current?.scrub(fsTimeAt(e.clientX));
  };
  const fsUp = () => {
    if (!fsDrag.current) return;
    fsDrag.current = false;
    busy.current = false;
    setDragging(null);
    const s = seeker.current;
    if (s?.target != null) s.seek(s.target);
    if (wasPlaying.current) void video.current?.play().catch(() => {});
    wasPlaying.current = false;
  };

  // --- Render ---------------------------------------------------------------

  const x = (t: number) => xOf(t, view, width);
  const shownTrim = trim;
  const thumbTimes = useMemo(() => {
    if (!(dur > 0)) return [];
    const keys = kf?.keys.filter((k) => k < dur) ?? [];
    // Few or no keyframes known: evenly, about one picture per 1.5 s.
    const n = Math.min(MAX_THUMBS, Math.max(8, Math.ceil(dur / 1.5)));
    const base = keys.length >= 4 ? keys : Array.from({ length: n }, (_, i) => ((i + 0.5) * dur) / n);
    if (base.length <= MAX_THUMBS) return base;
    return Array.from({ length: MAX_THUMBS }, (_, i) => base[Math.floor((i * base.length) / MAX_THUMBS)]);
  }, [kf, dur]);
  const visible = (t: number) => t >= view.start - 0.5 && t <= view.start + view.span + 0.5;
  const sound = muted || volume === 0 ? <SpeakerSlash size={18} weight="fill" aria-hidden /> : volume < 0.5 ? <SpeakerLow size={18} weight="fill" aria-hidden /> : <SpeakerHigh size={18} weight="fill" aria-hidden />;
  const ready = width > 0 && dur > 0;

  return (
    <div className={`pc${dragging ? " dragging" : ""}${fs ? " fs" : ""}${fs && idle ? " idle" : ""}`}>
      {fs && (
        <div className="fs-controls">
          <div
            className="fs-seek"
            ref={fsSeek}
            onPointerDown={fsDown}
            onPointerMove={fsMove}
            onPointerUp={fsUp}
            onPointerCancel={fsUp}
            onLostPointerCapture={fsUp}
            role="slider"
            aria-label="Position"
            aria-valuemin={0}
            aria-valuemax={Math.round(dur)}
            tabIndex={0}
          >
            <div className="fs-track">
              <div className="fs-fill" ref={fsFill}>
                <span className="fs-knob" />
              </div>
            </div>
          </div>
          <div className="fs-bar">
            <button type="button" className="pc-btn" onClick={toggle} aria-label={paused ? "Play" : "Pause"} title={paused ? "Play (Space)" : "Pause (Space)"}>
              {paused ? <Play size={22} weight="fill" aria-hidden /> : <Pause size={22} weight="fill" aria-hidden />}
            </button>
            <span className="pc-sound">
              <button type="button" className="pc-btn" onClick={() => { if (video.current) video.current.muted = !video.current.muted; }} aria-label={muted ? "Unmute" : "Mute"} title="Mute (M)">
                {sound}
              </button>
              <input
                className="pc-vol"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                aria-label="Volume"
                style={{ "--vol": `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
                onChange={(e) => {
                  const v = video.current;
                  if (!v) return;
                  v.volume = Number(e.target.value);
                  v.muted = v.volume === 0;
                }}
              />
            </span>
            <span className="fs-time" ref={fsTime}>{`0:00 / ${clock(dur)}`}</span>
            <span className="spacer" />
            <button type="button" className="pc-btn" onClick={fullscreen} aria-label="Exit fullscreen" title="Exit fullscreen (F / Esc)">
              <CornersIn size={20} weight="bold" aria-hidden />
            </button>
          </div>
        </div>
      )}
      <div
        className={`tl${trim ? " cutting" : ""}`}
        ref={area}
        onPointerDown={down("seek")}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onLostPointerCapture={up}
        onPointerLeave={() => hover.current?.classList.remove("on")}
        role="slider"
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={Math.round(dur)}
        tabIndex={0}
      >
        <div className="tl-lane" style={{ height: LANE_H }}>
          {ready &&
            marks.filter(visible).map((t, i) => (
              <button
                key={`m${i}`}
                type="button"
                className="tl-mark"
                style={{ left: x(t) }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => seek(t - 3)}
                title={`Fight at ${clock(t)}`}
                aria-label={`Jump to the fight at ${clock(t)}`}
              />
            ))}
          {ready &&
            bookmarkKey &&
            bookmarks.filter(visible).map((t) => (
              <button
                key={`b${t}`}
                type="button"
                className="tl-bookmark"
                style={{ left: x(t) }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => seek(t)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  toggleBookmark(bookmarkKey, t);
                }}
                title={`Bookmark at ${clock(t, 1)} (right-click to remove)`}
                aria-label={`Jump to the bookmark at ${clock(t, 1)}`}
              >
                <BookmarkSimple size={12} weight="fill" aria-hidden />
              </button>
            ))}
        </div>
        <div className="tl-strip" style={{ height: STRIP_H }}>
          <Filmstrip src={src} times={thumbTimes} dur={dur} view={view} width={width} height={STRIP_H} busy={busy} />
          {ready && marks.filter(visible).map((t, i) => <span key={`l${i}`} className="tl-mark-line" style={{ left: x(t) }} />)}
          {ready && canTrim && onTrim && (
            <>
              {shownTrim && <span className="tl-dim" style={{ left: 0, width: Math.max(0, x(shownTrim.start)) }} />}
              {shownTrim && <span className="tl-dim" style={{ left: Math.min(width, x(shownTrim.end)), right: 0 }} />}
              <div
                className="tl-sel"
                style={{
                  // Zoomed in, an edge off screen is pinned just past the strip (and its handle hidden).
                  left: Math.max(-4, x(shownTrim?.start ?? 0)),
                  width: Math.max(0, Math.min(width + 4, x(shownTrim?.end ?? dur)) - Math.max(-4, x(shownTrim?.start ?? 0))),
                }}
              >
                <button
                  type="button"
                  className="tl-handle start"
                  hidden={x(shownTrim?.start ?? 0) < -4}
                  onPointerDown={down("start")}
                  aria-label={shownTrim ? `Trim start ${fine(shownTrim.start)}` : "Drag to trim the start"}
                  title="Drag: where the trim starts (I)"
                >
                  {shownTrim && <span className="tl-handle-tip">{fine(shownTrim.start)}</span>}
                </button>
                <button
                  type="button"
                  className="tl-handle end"
                  hidden={x(shownTrim?.end ?? dur) > width + 4}
                  onPointerDown={down("end")}
                  aria-label={shownTrim ? `Trim end ${fine(shownTrim.end)}` : "Drag to trim the end"}
                  title="Drag: where the trim ends (O)"
                >
                  {shownTrim && <span className="tl-handle-tip">{fine(shownTrim.end)}</span>}
                </button>
              </div>
            </>
          )}
        </div>
        {peaks && peaks.length > 0 && <canvas ref={wave} className="tl-wave" style={{ height: WAVE_H }} aria-hidden="true" />}
        <div className="tl-hover" ref={hover} aria-hidden="true">
          <span ref={hoverTip} />
        </div>
        <div className="tl-head" ref={head} aria-hidden="true">
          <span className="tl-head-tip" ref={headTip} />
          <span className="tl-head-knob" />
        </div>
      </div>

      {zoomed && (
        <div className="tl-scroll" aria-hidden="true">
          <span
            className="tl-scroll-thumb"
            onPointerDown={down("scroll")}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={up}
            style={{ left: `${(view.start / dur) * 100}%`, width: `${(view.span / dur) * 100}%` }}
          />
        </div>
      )}
      <div className="pc-bar">
        <div className="pc-left">
          <button type="button" className="pc-btn play" onClick={toggle} aria-label={paused ? "Play" : "Pause"} title={paused ? "Play (Space)" : "Pause (Space)"}>
            {paused ? <Play size={18} weight="fill" aria-hidden /> : <Pause size={18} weight="fill" aria-hidden />}
          </button>
          <span className="pc-time">
            <span ref={nowText}>0:00.00</span>
            <span className="total"> / {clock(dur, 2)}</span>
          </span>
          <span className="pc-sound">
            <button type="button" className="pc-btn" onClick={() => { if (video.current) video.current.muted = !video.current.muted; }} aria-label={muted ? "Unmute" : "Mute"} title="Mute (M)">
              {sound}
            </button>
            <input
              className="pc-vol"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              aria-label="Volume"
              style={{ "--vol": `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
              onChange={(e) => {
                const v = video.current;
                if (!v) return;
                v.volume = Number(e.target.value);
                v.muted = v.volume === 0;
              }}
            />
          </span>
          {rate !== 1 && <span className="pc-rate" title="Playback speed (< / >)">{rate}×</span>}
        </div>

        <div className="pc-right">
          {trim ? (
            <>
              <span className="pc-trim" role="status">
                <Scissors size={15} weight="bold" aria-hidden />
                <b>Keep {fine(trim.start)} – {fine(trim.end)}</b>
                <span>{(trim.end - trim.start).toFixed(1)} s</span>
              </span>
              {saving ? (
                <span className="pc-saving" role="status">{saving}</span>
              ) : (
                <>
                  <button type="button" className="pc-text-btn" onClick={() => onTrim?.(null)} title="Put the whole clip back (Esc)">Undo</button>
                  {onSave && (
                    <button type="button" className="pc-save" onClick={onSave} title="Save the kept part as a new clip; the original stays (Enter)">
                      <Check size={16} weight="bold" aria-hidden />
                      Save
                    </button>
                  )}
                </>
              )}
            </>
          ) : (
            canTrim && onTrim && dur > 0 && <span className="pc-hint">Drag the edges of the timeline to trim</span>
          )}
          {bookmarkKey && (
            <button type="button" className="pc-btn" onClick={bookmark} aria-label="Bookmark this moment" title="Bookmark this moment (B). Right-click a bookmark to remove it">
              <BookmarkSimple size={18} weight="bold" aria-hidden />
            </button>
          )}
          <span className="pc-help-wrap">
            <button type="button" className={help ? "pc-btn on" : "pc-btn"} onClick={() => setHelp((h) => !h)} aria-expanded={help} aria-label="Keyboard shortcuts" title="Keyboard shortcuts">
              <Keyboard size={18} weight="bold" aria-hidden />
            </button>
            {help && (
              <div className="pc-help" role="dialog" aria-label="Keyboard shortcuts" onPointerDown={(e) => e.stopPropagation()}>
                {SHORTCUTS.map(([k, what]) => (
                  <div key={k}>
                    <kbd>{k}</kbd>
                    <span>{what}</span>
                  </div>
                ))}
              </div>
            )}
          </span>
          <button type="button" className="pc-btn" onClick={fullscreen} aria-label="Fullscreen" title="Fullscreen (F)">
            <CornersOut size={18} weight="bold" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}
