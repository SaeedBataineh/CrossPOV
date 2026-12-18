import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowClockwise, ArrowCounterClockwise, CaretLeft, CornersOut, FilmStrip, MagnifyingGlass, MusicNotes, Pause, Play, Plus, Scissors, SpeakerHigh, SpeakerSlash, Trash } from "@phosphor-icons/react";
import { Select } from "../components/Select";
import { cardTitle, clipPicture } from "../components/ui";
import { openContextMenu } from "../components/ContextMenu";
import { audioFileInfo, audioFileSrc, audioPeaks, clipSourceTracks, clipVideoSrc, exportEdit, isDesktop, onExportProgress, pickAudioFiles, shownMs, type ClipInfo } from "../lib/backend";
import {
  audioLen,
  clipAt,
  clipLen,
  byTime,
  clipEnd,
  emptyProject,
  exportPayload,
  mixesSources,
  fmtTime,
  freeSpot,
  migrate,
  moveClip,
  newId,
  placeAudio,
  rulerStep,
  SPEEDS,
  splitAt,
  totalLen,
  trimAudio,
  trimClip,
  type AClip,
  type Project,
  type Speed,
  type VClip,
} from "../lib/editor";
import { friendlyError } from "../lib/errors";
import { useTitles } from "../lib/titles";
import { timeAgo, type ShowToast } from "../lib/useRecorder";

const SAVE_KEY = "crosspov.editor.project";
const AUDIO_KEY = "crosspov.editor.audio";
const CLIP_MIME = "application/x-crosspov-clip";
const AUDIO_MIME = "application/x-crosspov-audio";
/** Width of the track names on the left of the timeline. */
const HEAD = 96;
/** Space around the tracks inside the timeline. */
const PAD = 16;

type Sel = { kind: "v" | "a"; id: string } | null;
type Tab = "clips" | "audio";
type Mute = { video: boolean; a1: boolean; a2: boolean };

/** An audio file you added: kept between sessions. */
interface LibAudio {
  path: string;
  name: string;
  duration: number;
}

const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const where = (p: string) => p.split(/[\\/]/).slice(-2, -1)[0] ?? "";
const playable = (c: ClipInfo) => /\.mp4$/i.test(c.path);

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* not kept: fine */
  }
}

/** A file's sound as peaks, read once per file. */
const peakCache = new Map<string, Promise<number[] | null>>();
function peaksFor(path: string, audio: boolean): Promise<number[] | null> {
  let p = peakCache.get(path);
  if (!p) {
    p = audio ? audioFileInfo(path).then((i) => (i.peaks.length ? i.peaks : null), () => null) : audioPeaks(path);
    peakCache.set(path, p);
  }
  return p;
}

function usePeaks(path: string, audio: boolean) {
  const [peaks, setPeaks] = useState<number[] | null>(null);
  useEffect(() => {
    let alive = true;
    void peaksFor(path, audio).then((p) => alive && setPeaks(p));
    return () => {
      alive = false;
    };
  }, [path, audio]);
  return peaks;
}

/** The part `from`..`to` (0..1 of the file) of a file's sound, drawn to fill the canvas. */
function Wave({ path, audio, from, to, color }: { path: string; audio: boolean; from: number; to: number; color: string }) {
  const peaks = usePeaks(path, audio);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const draw = () => {
      const w = Math.max(1, Math.round(c.clientWidth * devicePixelRatio));
      const h = Math.max(1, Math.round(c.clientHeight * devicePixelRatio));
      c.width = w;
      c.height = h;
      const g = c.getContext("2d");
      if (!g) return;
      g.clearRect(0, 0, w, h);
      if (!peaks?.length) return;
      // Game sound is loud nearly all the time, so raw peaks fill the strip.
      // Spread this file's quiet..loud range over the height instead.
      const sorted = peaks.slice().sort((x, y) => x - y);
      const lo = sorted[Math.floor(sorted.length * 0.05)] ?? 0;
      const hi = sorted[sorted.length - 1] ?? 1;
      const range = Math.max(hi - lo, 1e-3);
      g.fillStyle = color;
      const step = Math.max(2, Math.round(3 * devicePixelRatio));
      const bar = Math.max(1, step - 1);
      for (let x = 0; x < w; x += step) {
        const f = from + ((to - from) * x) / w;
        // The loudest bin under this bar.
        const i0 = Math.max(0, Math.floor(f * peaks.length));
        const i1 = Math.min(peaks.length, Math.max(i0 + 1, Math.ceil((from + ((to - from) * (x + step)) / w) * peaks.length)));
        let v = 0;
        for (let i = i0; i < i1; i++) v = Math.max(v, peaks[i]);
        const k = Math.min(1, Math.max(0, (v - lo) / range));
        const bh = Math.max(1, (0.08 + 0.84 * k * k) * h);
        g.fillRect(x, (h - bh) / 2, bar, bh);
      }
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(c);
    return () => ro.disconnect();
  }, [peaks, from, to, color]);
  return <canvas ref={ref} className="ed-wave" aria-hidden />;
}

/** Undo and redo around a project. `live` changes (while dragging) aren't steps; `commit` makes one. */
function useHistory(initial: () => Project) {
  const [state, setState] = useState(initial);
  const past = useRef<Project[]>([]);
  const future = useRef<Project[]>([]);
  const mark = useRef<Project | null>(null);
  const [, bump] = useState(0);
  const commit = useCallback((next: Project | ((p: Project) => Project)) => {
    setState((cur) => {
      const n = typeof next === "function" ? next(cur) : next;
      if (n === cur) {
        mark.current = null;
        return cur;
      }
      past.current = [...past.current.slice(-99), mark.current ?? cur];
      future.current = [];
      mark.current = null;
      return n;
    });
    bump((x) => x + 1);
  }, []);
  /** Starts a drag: changes until `commit` count as one step. */
  const begin = useCallback(() => {
    setState((cur) => {
      mark.current = cur;
      return cur;
    });
  }, []);
  const live = useCallback((next: (p: Project) => Project) => setState(next), []);
  const undo = useCallback(() => {
    setState((cur) => {
      const prev = past.current.at(-1);
      if (!prev) return cur;
      past.current = past.current.slice(0, -1);
      future.current = [cur, ...future.current];
      return prev;
    });
    bump((x) => x + 1);
  }, []);
  const redo = useCallback(() => {
    setState((cur) => {
      const next = future.current[0];
      if (!next) return cur;
      future.current = future.current.slice(1);
      past.current = [...past.current, cur];
      return next;
    });
    bump((x) => x + 1);
  }, []);
  return { project: state, commit, begin, live, undo, redo, canUndo: past.current.length > 0, canRedo: future.current.length > 0 };
}

/**
 * The video editor: your clips one after another on the video track, your
 * own audio files on two audio tracks. Trim by dragging edges, split at the
 * playhead, drag clips to reorder, then Export a new clip to My Clips.
 */
export default function Editor({
  clips,
  seed,
  onBack,
  onExported,
  notify,
  show,
}: {
  clips: ClipInfo[];
  /** A clip to put on the timeline when the editor opens. */
  seed?: ClipInfo | null;
  onBack: () => void;
  onExported: (c: ClipInfo) => void;
  notify: (text: string, tone: "good" | "bad" | "info") => void;
  show: ShowToast;
}) {
  useTitles();
  const { project, commit, begin, live, undo, redo, canUndo, canRedo } = useHistory(() => migrate(load<Project>(SAVE_KEY, emptyProject())));
  const [sel, setSel] = useState<Sel>(null);
  const [tab, setTab] = useState<Tab>("clips");
  const [query, setQuery] = useState("");
  const [lib, setLib] = useState<LibAudio[]>(() => load<LibAudio[]>(AUDIO_KEY, []));
  const [mute, setMute] = useState<Mute>({ video: false, a1: false, a2: false });
  const [t, setT] = useState(0);
  const tRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [exporting, setExporting] = useState<number | null>(null);
  const [srcs, setSrcs] = useState<Record<string, string | null>>({});
  /** Each clip file's own source tracks (game, mic, Discord...), played by themselves when one is turned up or down. */
  const [tracksOf, setTracksOf] = useState<Record<string, { index: number; name: string; url: string }[] | null>>({});
  const sourceEls = useRef(new Map<string, HTMLAudioElement>());
  const videos = useRef(new Map<string, HTMLVideoElement>());
  const audios = useRef(new Map<string, HTMLAudioElement>());
  const playerRef = useRef<HTMLDivElement>(null);
  const total = totalLen(project);

  // Kept as you go, so leaving and coming back finds your edit.
  useEffect(() => save(SAVE_KEY, project), [project]);
  useEffect(() => save(AUDIO_KEY, lib), [lib]);

  // Clips deleted elsewhere drop off the timeline.
  const known = useMemo(() => new Set(clips.map((c) => c.path)), [clips]);
  useEffect(() => {
    if (!clips.length) return;
    if (project.clips.some((c) => !known.has(c.path))) commit((p) => ({ ...p, clips: p.clips.filter((c) => known.has(c.path)) }));
  }, [known, clips.length, project.clips, commit]);

  const addClip = useCallback(
    (c: ClipInfo, at?: number) => {
      if (!playable(c)) {
        notify("This clip can't be edited in the app (MKV). Pick an MP4 clip.", "info");
        return;
      }
      const len = c.durationSec ?? 30;
      const id = newId();
      commit((p) => {
        // Where it's dropped (or after the last clip), moved only as far as it takes not to cover another clip.
        const v: VClip = { id, path: c.path, name: cardTitle(c), thumb: clipPicture(c), at: freeSpot(p.clips, len, at ?? totalLen(p)), duration: len, start: 0, end: len, volume: 1, speed: 1 };
        return { ...p, clips: byTime([...p.clips, v]) };
      });
      setSel({ kind: "v", id });
    },
    [commit, notify],
  );

  // Opened from a clip: it goes on the end of the timeline (once).
  const seeded = useRef<string | null>(null);
  useEffect(() => {
    if (!seed || seeded.current === seed.path) return;
    seeded.current = seed.path;
    addClip(seed);
  }, [seed, addClip]);

  const addAudio = useCallback(
    (a: LibAudio, at: number, track?: 1 | 2) => {
      const id = newId();
      commit((p) => {
        const spot = track ? { track, at } : placeAudio(p.audio, at, a.duration);
        const x: AClip = { id, path: a.path, name: a.name, track: spot.track, at: Math.max(0, spot.at), duration: a.duration, start: 0, end: a.duration, volume: 1 };
        return { ...p, audio: [...p.audio, x] };
      });
      setSel({ kind: "a", id });
    },
    [commit],
  );

  async function importAudio() {
    const paths = await pickAudioFiles();
    for (const path of paths) {
      if (lib.some((a) => a.path === path)) continue;
      try {
        const info = await audioFileInfo(path);
        if (!info.durationSec) throw new Error("This file has no sound CrossPOV can read.");
        if (info.peaks.length) peakCache.set(path, Promise.resolve(info.peaks));
        setLib((l) => [{ path, name: fileName(path), duration: info.durationSec ?? 0 }, ...l]);
      } catch (err) {
        notify(`${fileName(path)}: ${friendlyError(String(err))}`, "bad");
      }
    }
  }

  // Players: one video per clip file, one audio element per audio file.
  const paths = useMemo(() => [...new Set(project.clips.map((c) => c.path))], [project.clips]);
  const audioPaths = useMemo(() => [...new Set(project.audio.map((a) => a.path))], [project.audio]);
  useEffect(() => {
    for (const p of paths)
      if (!(p in srcs)) {
        setSrcs((s) => ({ ...s, [p]: null }));
        clipVideoSrc(p).then((u) => setSrcs((s) => ({ ...s, [p]: u })), () => undefined);
      }
    for (const p of paths)
      if (!(p in tracksOf)) {
        setTracksOf((s) => ({ ...s, [p]: null }));
        clipSourceTracks(p).then(
          (t) => setTracksOf((s) => ({ ...s, [p]: t })),
          () => setTracksOf((s) => ({ ...s, [p]: [] })),
        );
      }
    for (const p of audioPaths)
      if (!(p in srcs)) {
        setSrcs((s) => ({ ...s, [p]: null }));
        audioFileSrc(p).then((u) => setSrcs((s) => ({ ...s, [p]: u })), () => undefined);
      }
  }, [paths, audioPaths, srcs, tracksOf]);

  // Clips with source tracks get a volume for each (100% to start).
  useEffect(() => {
    if (!project.clips.some((c) => !c.sources && tracksOf[c.path]?.length)) return;
    live((p) => ({
      ...p,
      clips: p.clips.map((c) => (!c.sources && tracksOf[c.path]?.length ? { ...c, sources: tracksOf[c.path]!.map((t) => ({ index: t.index, name: t.name, volume: 1 })) } : c)),
    }));
  }, [project.clips, tracksOf, live]);

  const proj = useRef(project);
  proj.current = project;
  const muteRef = useRef(mute);
  muteRef.current = mute;
  const at = clipAt(project.clips, t);
  const activePath = at ? project.clips[at.index].path : null;

  /** Shows the frame at timeline time `time` (not playing). */
  const seek = useCallback((time: number) => {
    const p = proj.current;
    const tt = Math.max(0, Math.min(time, totalLen(p)));
    tRef.current = tt;
    setT(tt);
    const hit = clipAt(p.clips, tt);
    if (hit) {
      const v = videos.current.get(p.clips[hit.index].path);
      if (v && Math.abs(v.currentTime - hit.fileTime) > 0.01) v.currentTime = hit.fileTime;
    }
  }, []);

  // Playback: the clip playing drives the clock (in a gap, the wall clock
  // does, over a black picture); audio files follow it.
  useEffect(() => {
    if (!playing) {
      videos.current.forEach((v) => v.pause());
      audios.current.forEach((a) => a.pause());
      sourceEls.current.forEach((a) => a.pause());
      return;
    }
    let raf = 0;
    let idx = -1;
    let last = performance.now();
    const startClip = (i: number, fileTime: number) => {
      const c = proj.current.clips[i];
      const v = videos.current.get(c.path);
      videos.current.forEach((o) => o !== v && o.pause());
      idx = i;
      if (!v) return;
      v.currentTime = fileTime;
      v.playbackRate = c.speed;
      v.volume = muteRef.current.video ? 0 : c.volume;
      void v.play().catch(() => undefined);
    };
    const end0 = totalLen(proj.current);
    if (end0 <= 0) {
      setPlaying(false);
      return;
    }
    if (tRef.current >= end0 - 0.05) tRef.current = 0;
    const first = clipAt(proj.current.clips, tRef.current);
    if (first) startClip(first.index, first.fileTime);
    const tick = (ts: number) => {
      const p = proj.current;
      const end = totalLen(p);
      const wall = Math.max(0, (ts - last) / 1000);
      last = ts;
      let now = tRef.current;
      const c = idx >= 0 ? p.clips[idx] : undefined;
      const v = c && videos.current.get(c.path);
      if (c && v) {
        // A source turned up or down: the video goes quiet and its tracks play instead, each at its volume.
        const split = mixesSources(c);
        v.volume = muteRef.current.video || split ? 0 : c.volume;
        v.playbackRate = c.speed;
        now = c.at + Math.max(0, v.currentTime - c.start) / c.speed;
        if (v.currentTime >= c.end - 0.03 || v.ended) {
          v.pause();
          now = clipEnd(c);
          idx = -1;
        }
      } else {
        // A gap (or a clip still loading): time just runs.
        idx = -1;
        now += wall;
      }
      if (now >= end - 0.001) {
        videos.current.forEach((o) => o.pause());
        audios.current.forEach((o) => o.pause());
        sourceEls.current.forEach((o) => o.pause());
        tRef.current = end;
        setT(end);
        setPlaying(false);
        return;
      }
      if (idx < 0) {
        const hit = clipAt(p.clips, now);
        if (hit) startClip(hit.index, hit.fileTime);
      }
      tRef.current = now;
      setT(now);
      const cur = idx >= 0 ? p.clips[idx] : undefined;
      const curV = cur && videos.current.get(cur.path);
      const playingSources = new Set<HTMLAudioElement>();
      if (cur && curV && !curV.paused && mixesSources(cur) && !muteRef.current.video) {
        for (const src of cur.sources ?? []) {
          const el = sourceEls.current.get(`${cur.path}#${src.index}`);
          if (!el) continue;
          playingSources.add(el);
          el.volume = Math.min(1, cur.volume * src.volume);
          el.playbackRate = cur.speed;
          if (el.paused) {
            el.currentTime = curV.currentTime;
            void el.play().catch(() => undefined);
          } else if (Math.abs(el.currentTime - curV.currentTime) > 0.15) el.currentTime = curV.currentTime;
        }
      }
      sourceEls.current.forEach((el) => !playingSources.has(el) && !el.paused && el.pause());
      for (const a of p.audio) {
        const el = audios.current.get(a.id);
        if (!el) continue;
        const off = a.track === 1 ? muteRef.current.a1 : muteRef.current.a2;
        const inside = now >= a.at && now < a.at + audioLen(a);
        if (inside && !off) {
          const want = a.start + (now - a.at);
          el.volume = a.volume;
          if (el.paused) {
            el.currentTime = want;
            void el.play().catch(() => undefined);
          } else if (Math.abs(el.currentTime - want) > 0.25) el.currentTime = want;
        } else if (!el.paused) el.pause();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);

  // Edits move the picture to where the playhead now is.
  useEffect(() => {
    if (!playing) seek(tRef.current);
  }, [project, playing, seek]);

  const selClip = sel?.kind === "v" ? project.clips.find((c) => c.id === sel.id) : undefined;
  const selAudio = sel?.kind === "a" ? project.audio.find((a) => a.id === sel.id) : undefined;
  const canSplit = Boolean(splitAt(project, t, sel ?? undefined));

  const doSplit = useCallback(() => {
    const next = splitAt(proj.current, tRef.current, sel ?? undefined);
    if (next) commit(next);
  }, [sel, commit]);
  const doDelete = useCallback(() => {
    if (!sel) return;
    commit((p) => (sel.kind === "v" ? { ...p, clips: p.clips.filter((c) => c.id !== sel.id) } : { ...p, audio: p.audio.filter((a) => a.id !== sel.id) }));
    setSel(null);
  }, [sel, commit]);

  // Keys: Space plays, S splits, Delete removes, Ctrl+Z / Ctrl+Y undo and redo, ← → step.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.ctrlKey || e.metaKey) && k === "y") {
        e.preventDefault();
        redo();
      } else if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      } else if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (k === "s") {
        doSplit();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        doDelete();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        setPlaying(false);
        seek(tRef.current + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 5 : 1));
      } else if (e.key === "Escape") {
        setSel(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo, doSplit, doDelete, seek]);

  async function doExport() {
    if (!project.clips.length || exporting != null) return;
    setPlaying(false);
    setExporting(0);
    const stop = await onExportProgress((d) => setExporting(d));
    try {
      const payload = exportPayload({
        ...project,
        clips: project.clips.map((c) => (mute.video ? { ...c, volume: 0 } : c)),
        audio: project.audio.filter((a) => !(a.track === 1 ? mute.a1 : mute.a2)),
      });
      const made = await exportEdit(payload);
      onExported(made);
      show({ text: `"${project.name || "Edit"}" saved to your clips.`, tone: "good" });
    } catch (err) {
      notify(friendlyError(String(err)), "bad");
    } finally {
      stop();
      setExporting(null);
    }
  }

  // ---------- Timeline sizes ----------
  const laneRef = useRef<HTMLDivElement>(null);
  const [laneW, setLaneW] = useState(800);
  useEffect(() => {
    const el = laneRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setLaneW(el.clientWidth));
    ro.observe(el);
    setLaneW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const audioEnd = project.audio.reduce((n, a) => Math.max(n, a.at + audioLen(a)), 0);
  /** The scale stays put while you drag, so the edge stays under the mouse. */
  const [frozenSpan, setFrozenSpan] = useState<number | null>(null);
  const span = frozenSpan ?? Math.max(10, total, audioEnd) * 1.04;
  const pps = Math.max(1, laneW / span);
  const step = rulerStep(pps);
  const timeAtX = (clientX: number) => {
    const r = laneRef.current?.getBoundingClientRect();
    return r ? Math.max(0, (clientX - r.left) / pps) : 0;
  };

  // ---------- Dragging on the timeline ----------
  const drag = useRef<{ kind: "seek" | "vmove" | "vtrim" | "amove" | "atrim"; id?: string; edge?: "start" | "end"; x0: number; t0: number; orig?: VClip | AClip; moved: boolean } | null>(null);

  function onLanePointerDown(e: ReactPointerEvent) {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setPlaying(false);
    setSel(null);
    drag.current = { kind: "seek", x0: e.clientX, t0: 0, moved: false };
    seek(timeAtX(e.clientX));
  }

  function onItemPointerDown(e: ReactPointerEvent, kind: "v" | "a", id: string) {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setPlaying(false);
    setSel({ kind, id });
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const edge = e.clientX - r.left < 9 ? "start" : r.right - e.clientX < 9 ? "end" : undefined;
    const orig = kind === "v" ? project.clips.find((c) => c.id === id) : project.audio.find((a) => a.id === id);
    begin();
    setFrozenSpan(span);
    drag.current = { kind: kind === "v" ? (edge ? "vtrim" : "vmove") : edge ? "atrim" : "amove", id, edge, x0: e.clientX, t0: timeAtX(e.clientX), orig, moved: false };
  }

  function onPointerMove(e: ReactPointerEvent) {
    const d = drag.current;
    if (!d) return;
    if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
    const now = timeAtX(e.clientX);
    const dt = (e.clientX - d.x0) / pps;
    if (d.kind === "seek") {
      seek(now);
    } else if (d.kind === "vtrim" && d.orig && d.edge) {
      const o = d.orig as VClip;
      const base = d.edge === "start" ? o.start : o.end;
      live((p) => ({ ...p, clips: p.clips.map((c) => (c.id === d.id ? trimClip(o, d.edge!, base + dt * o.speed, p.clips) : c)) }));
    } else if (d.kind === "vmove" && d.orig && d.moved) {
      const o = d.orig as VClip;
      live((p) => ({ ...p, clips: moveClip(p.clips, o.id, o.at + dt) }));
    } else if (d.kind === "atrim" && d.orig && d.edge) {
      const o = d.orig as AClip;
      const base = d.edge === "start" ? o.start : o.end;
      live((p) => ({ ...p, audio: p.audio.map((a) => (a.id === d.id ? trimAudio(o, d.edge!, base + dt) : a)) }));
    } else if (d.kind === "amove" && d.orig && d.moved) {
      const o = d.orig as AClip;
      const lane = document.elementsFromPoint(e.clientX, e.clientY).find((x) => (x as HTMLElement).dataset?.track);
      const track = lane ? (Number((lane as HTMLElement).dataset.track) as 1 | 2) : o.track;
      live((p) => ({ ...p, audio: p.audio.map((a) => (a.id === d.id ? { ...a, at: Math.max(0, o.at + dt), track } : a)) }));
    }
  }

  function onPointerUp() {
    const d = drag.current;
    drag.current = null;
    setFrozenSpan(null);
    if (!d || d.kind === "seek") return;
    if (!d.moved) {
      // A click on a clip: select it and put the playhead there.
      commit((p) => p);
      seek(d.t0);
      return;
    }
    commit((p) => ({ ...p }));
  }

  /** Right-click on a clip or audio file on the timeline. */
  function onItemMenu(e: ReactMouseEvent, kind: "v" | "a", id: string) {
    e.preventDefault();
    e.stopPropagation();
    setPlaying(false);
    setSel({ kind, id });
    const where = timeAtX(e.clientX);
    const remove = () => {
      commit((p) => (kind === "v" ? { ...p, clips: p.clips.filter((c) => c.id !== id) } : { ...p, audio: p.audio.filter((a) => a.id !== id) }));
      setSel(null);
    };
    const split = splitAt(proj.current, where, { kind, id });
    openContextMenu(e.clientX, e.clientY, [
      ...(split
        ? [
            {
              label: "Split here",
              icon: <Scissors size={15} />,
              run: () => {
                const next = splitAt(proj.current, where, { kind, id });
                if (next) commit(next);
              },
            },
          ]
        : []),
      { label: "Delete", icon: <Trash size={15} />, danger: true, separator: Boolean(split), run: remove },
    ]);
  }

  // ---------- Dropping from the left ----------
  function onDropVideo(e: DragEvent) {
    const path = e.dataTransfer.getData(CLIP_MIME);
    const c = clips.find((x) => x.path === path);
    if (!c) return;
    e.preventDefault();
    addClip(c, timeAtX(e.clientX));
  }
  function onDropAudio(e: DragEvent, track: 1 | 2) {
    const path = e.dataTransfer.getData(AUDIO_MIME);
    const a = lib.find((x) => x.path === path);
    if (!a) return;
    e.preventDefault();
    addAudio(a, timeAtX(e.clientX), track);
  }
  const allowDrop = (mime: string) => (e: DragEvent) => {
    if (e.dataTransfer.types.includes(mime)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  };

  // ---------- Left side: your clips ----------
  const used = useMemo(() => new Set(project.clips.map((c) => c.path)), [project.clips]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return clips
      .filter((c) => !q || [cardTitle(c), c.name, c.streamer, c.map, c.game].filter(Boolean).join(" ").toLowerCase().includes(q))
      .sort((a, b) => shownMs(b) - shownMs(a))
      .slice(0, 120);
  }, [clips, query]);

  const ticks = [];
  for (let s = 0; s <= span; s += step.minor) {
    const major = Math.abs(s / step.major - Math.round(s / step.major)) < 1e-6;
    ticks.push(
      <span key={s} className={major ? "tick major" : "tick"} style={{ left: s * pps }}>
        {major && <b>{fmtTime(s, false)}</b>}
      </span>,
    );
  }

  const selName = selClip?.name ?? selAudio?.name;

  return (
    <div className="editor" onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
      <header className="ed-top">
        <button type="button" className="ed-icon" onClick={onBack} title="Back" aria-label="Back">
          <CaretLeft size={18} weight="bold" />
        </button>
        <input className="ed-name" size={Math.max(8, project.name.length + 1)} value={project.name} aria-label="Edit name" onFocus={begin} onChange={(e) => live((p) => ({ ...p, name: e.target.value }))} onBlur={() => commit((p) => ({ ...p }))} spellCheck={false} />
        <span className="ed-saved">{exporting != null ? "Exporting…" : "Saved"}</span>
        <span className="spacer" />
        <button type="button" className="ed-icon" onClick={undo} disabled={!canUndo} title="Undo (Ctrl+Z)" aria-label="Undo">
          <ArrowCounterClockwise size={18} />
        </button>
        <button type="button" className="ed-icon" onClick={redo} disabled={!canRedo} title="Redo (Ctrl+Y)" aria-label="Redo">
          <ArrowClockwise size={18} />
        </button>
        <button type="button" className="ed-export" onClick={() => void doExport()} disabled={!project.clips.length || exporting != null || !isDesktop}>
          {exporting != null ? `Exporting ${Math.round(exporting * 100)}%` : "Export"}
        </button>
      </header>

      <div className="ed-body">
        <nav className="ed-rail" aria-label="Add">
          <button type="button" className={tab === "clips" ? "on" : undefined} onClick={() => setTab("clips")}>
            <FilmStrip size={20} weight={tab === "clips" ? "fill" : "regular"} />
            Clips
          </button>
          <button type="button" className={tab === "audio" ? "on" : undefined} onClick={() => setTab("audio")}>
            <MusicNotes size={20} weight={tab === "audio" ? "fill" : "regular"} />
            Audio
          </button>
        </nav>

        <aside className="ed-drawer">
          {tab === "clips" ? (
            <>
              <h2>Clips</h2>
              <label className="ed-search">
                <MagnifyingGlass size={15} />
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search clips" aria-label="Search clips" />
              </label>
              <div className="ed-grid">
                {shown.map((c) => {
                  const pic = clipPicture(c);
                  return (
                    <button
                      type="button"
                      key={c.path}
                      className={`ed-card${used.has(c.path) ? " in" : ""}${playable(c) ? "" : " off"}`}
                      draggable={playable(c)}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(CLIP_MIME, c.path);
                        e.dataTransfer.effectAllowed = "copy";
                      }}
                      title={playable(c) ? "Drag onto the timeline" : "MKV clips can't be edited in the app"}
                    >
                      <span className="ed-thumb">
                        {pic && <img src={pic} alt="" loading="lazy" draggable={false} onError={(e) => (e.currentTarget.style.display = "none")} />}
                        {c.durationSec != null && <b>{fmtTime(c.durationSec, false)}</b>}
                      </span>
                      <span className="ed-card-name">{cardTitle(c)}</span>
                      <span className="ed-card-meta">{timeAgo(shownMs(c))}</span>
                    </button>
                  );
                })}
                {!shown.length && <p className="muted ed-empty">{clips.length ? "No clips match." : "Your clips show up here."}</p>}
              </div>
            </>
          ) : (
            <>
              <h2>Audio</h2>
              <button type="button" className="ed-add" onClick={() => void importAudio()} disabled={!isDesktop}>
                <Plus size={15} weight="bold" />
                Add audio file…
              </button>
              {lib.length > 0 && <h3>Your audio</h3>}
              <div className="ed-list">
                {lib.map((a) => (
                  <div
                    key={a.path}
                    className="ed-row"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(AUDIO_MIME, a.path);
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    title="Drag onto Audio 1 or Audio 2"
                  >
                    <span className="ed-row-text">
                      <b>{a.name}</b>
                      <span>{where(a.path)}</span>
                    </span>
                    <span className="ed-row-len">{fmtTime(a.duration, false)}</span>
                    <button
                      type="button"
                      className="ed-row-x"
                      aria-label={`Remove ${a.name} from the list`}
                      title="Remove from the list"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLib((l) => l.filter((x) => x.path !== a.path));
                      }}
                    >
                      <Trash size={14} />
                    </button>
                  </div>
                ))}
                {!lib.length && <p className="muted ed-empty">Add songs, voice lines or any sound from your PC. They stay here for your next edit.</p>}
              </div>
            </>
          )}
        </aside>

        <section className="ed-stage" ref={playerRef}>
          <div className="ed-video" onClick={() => setPlaying((p) => !p)}>
            {paths.map((p) =>
              srcs[p] ? (
                <video
                  key={p}
                  ref={(el) => {
                    if (el) videos.current.set(p, el);
                    else videos.current.delete(p);
                  }}
                  src={srcs[p] ?? undefined}
                  preload="auto"
                  playsInline
                  className={p === activePath ? "on" : undefined}
                  onLoadedData={() => !playing && seek(tRef.current)}
                />
              ) : null,
            )}
            {!project.clips.length && (
              <div className="ed-hint">
                <FilmStrip size={28} />
                <span>Drag a clip from the left onto the timeline.</span>
              </div>
            )}
          </div>
          {paths.flatMap((p) =>
            (tracksOf[p] ?? []).map((tr) => (
              <audio
                key={`${p}#${tr.index}`}
                ref={(el) => {
                  if (el) sourceEls.current.set(`${p}#${tr.index}`, el);
                  else sourceEls.current.delete(`${p}#${tr.index}`);
                }}
                src={tr.url}
                preload="auto"
              />
            )),
          )}
          {project.audio.map((a) =>
            srcs[a.path] ? (
              <audio
                key={a.id}
                ref={(el) => {
                  if (el) audios.current.set(a.id, el);
                  else audios.current.delete(a.id);
                }}
                src={srcs[a.path] ?? undefined}
                preload="auto"
              />
            ) : null,
          )}
          <div className="ed-controls">
            <button type="button" className="ed-play" onClick={() => setPlaying((p) => !p)} disabled={!project.clips.length} aria-label={playing ? "Pause" : "Play"}>
              {playing ? <Pause size={16} weight="fill" /> : <Play size={16} weight="fill" />}
            </button>
            <span className="ed-time">
              {fmtTime(t)} <span>/ {fmtTime(total)}</span>
            </span>
            <span className="spacer" />
            <button
              type="button"
              className="ed-icon"
              title="Full screen"
              aria-label="Full screen"
              onClick={() => {
                const el = playerRef.current?.querySelector(".ed-video");
                if (document.fullscreenElement) void document.exitFullscreen();
                else void (el as HTMLElement | null)?.requestFullscreen();
              }}
            >
              <CornersOut size={18} />
            </button>
          </div>
        </section>
      </div>

      <section className="ed-timeline" aria-label="Timeline">
        <div className="ed-bar">
          {selName ? (
            <>
              <span className={`ed-dot ${sel?.kind === "a" ? "a" : "v"}`} />
              <b className="ed-sel-name">{selName}</b>
              <span className="ed-sep" />
              <label className="ed-vol">
                Volume
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round((selClip?.volume ?? selAudio?.volume ?? 1) * 100)}
                  onPointerDown={begin}
                  onChange={(e) => {
                    const v = Number(e.target.value) / 100;
                    live((p) => (selClip ? { ...p, clips: p.clips.map((c) => (c.id === selClip.id ? { ...c, volume: v } : c)) } : { ...p, audio: p.audio.map((a) => (a.id === selAudio?.id ? { ...a, volume: v } : a)) }));
                  }}
                  onPointerUp={() => commit((p) => ({ ...p }))}
                  onKeyUp={() => commit((p) => ({ ...p }))}
                />
                <span className="mono">{Math.round((selClip?.volume ?? selAudio?.volume ?? 1) * 100)}%</span>
              </label>
              {selClip?.sources?.map((src) => (
                <label key={src.index} className="ed-vol ed-src" title={`${src.name}: its own track in this clip`}>
                  {src.name}
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={Math.round(src.volume * 100)}
                    onPointerDown={begin}
                    onChange={(e) => {
                      const v = Number(e.target.value) / 100;
                      live((p) => ({ ...p, clips: p.clips.map((c) => (c.id === selClip.id ? { ...c, sources: c.sources?.map((x) => (x.index === src.index ? { ...x, volume: v } : x)) } : c)) }));
                    }}
                    onPointerUp={() => commit((p) => ({ ...p }))}
                    onKeyUp={() => commit((p) => ({ ...p }))}
                  />
                  <span className="mono">{Math.round(src.volume * 100)}%</span>
                </label>
              ))}
              {selClip && (
                <>
                  <span className="ed-sep" />
                  <span className="ed-speed">
                    Speed
                    <Select<Speed>
                      label="Speed"
                      value={selClip.speed}
                      options={SPEEDS.map((s) => ({ value: s, label: `${s}×` }))}
                      onChange={(s) => commit((p) => ({ ...p, clips: p.clips.map((c) => (c.id === selClip.id ? { ...c, speed: s } : c)) }))}
                    />
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="muted ed-tip">Click a clip to change its volume{project.clips.length ? " or speed" : ""}. Drag edges to trim, drag clips to move them, right-click to delete.</span>
          )}
          <span className="spacer" />
          <button type="button" className="ed-tool" onClick={doSplit} disabled={!canSplit} title="Split at the playhead (S)">
            <Scissors size={16} />
            Split
          </button>
          <button type="button" className="ed-tool" onClick={doDelete} disabled={!sel} title="Delete (Del)">
            <Trash size={16} />
            Delete
          </button>
        </div>

        <div className="ed-tracks" style={{ ["--head" as string]: `${HEAD}px`, ["--pad" as string]: `${PAD}px` }}>
          <div className="ed-heads">
            <span className="ed-head ruler" />
            <span className="ed-head v">
              Video
              <MuteButton off={mute.video} onClick={() => setMute((m) => ({ ...m, video: !m.video }))} what="the clips' sound" />
            </span>
            <span className="ed-head a">
              Audio 1
              <MuteButton off={mute.a1} onClick={() => setMute((m) => ({ ...m, a1: !m.a1 }))} what="Audio 1" />
            </span>
            <span className="ed-head a">
              Audio 2
              <MuteButton off={mute.a2} onClick={() => setMute((m) => ({ ...m, a2: !m.a2 }))} what="Audio 2" />
            </span>
          </div>
          <div className="ed-lanes" ref={laneRef} onPointerDown={onLanePointerDown}>
            <div className="ed-ruler">{ticks}</div>
            <div className="ed-lane v" onDragOver={allowDrop(CLIP_MIME)} onDrop={onDropVideo}>
              {project.clips.map((c) => (
                <div
                  key={c.id}
                  className={`ed-clip${sel?.id === c.id ? " sel" : ""}${mute.video ? " muted" : ""}`}
                  style={{ left: c.at * pps, width: Math.max(4, clipLen(c) * pps - 2) }}
                  onPointerDown={(e) => onItemPointerDown(e, "v", c.id)}
                  onContextMenu={(e) => onItemMenu(e, "v", c.id)}
                >
                  <span className="ed-strip" style={c.thumb ? { backgroundImage: `url("${c.thumb}")` } : undefined} />
                  <Wave path={c.path} audio={false} from={c.start / c.duration} to={c.end / c.duration} color="rgba(106,183,255,0.6)" />
                  <span className="ed-label">
                    {c.name}
                    {c.speed !== 1 ? ` · ${c.speed}×` : ""}
                  </span>
                  <i className="ed-edge l" />
                  <i className="ed-edge r" />
                </div>
              ))}
              {!project.clips.length && <span className="ed-drop">Drop clips here</span>}
            </div>
            {([1, 2] as const).map((track) => (
              <div key={track} className="ed-lane a" data-track={track} onDragOver={allowDrop(AUDIO_MIME)} onDrop={(e) => onDropAudio(e, track)}>
                {project.audio
                  .filter((a) => a.track === track)
                  .map((a) => (
                    <div
                      key={a.id}
                      className={`ed-audio${sel?.id === a.id ? " sel" : ""}${(track === 1 ? mute.a1 : mute.a2) ? " muted" : ""}`}
                      style={{ left: a.at * pps, width: Math.max(4, audioLen(a) * pps) }}
                      onPointerDown={(e) => onItemPointerDown(e, "a", a.id)}
                      onContextMenu={(e) => onItemMenu(e, "a", a.id)}
                    >
                      <Wave path={a.path} audio from={a.start / a.duration} to={a.end / a.duration} color="rgba(63,208,127,0.55)" />
                      <span className="ed-label">{a.name}</span>
                      <i className="ed-edge l" />
                      <i className="ed-edge r" />
                    </div>
                  ))}
                {!project.audio.some((a) => a.track === track) && <span className="ed-drop">Drop audio here</span>}
              </div>
            ))}
            {total > 0 && <span className="ed-end" style={{ left: total * pps }} title="The video ends here" />}
            <span className="ed-playhead" style={{ left: t * pps }} />
          </div>
        </div>
      </section>
    </div>
  );
}

function MuteButton({ off, onClick, what }: { off: boolean; onClick: () => void; what: string }) {
  return (
    <button type="button" className={`ed-mute${off ? " off" : ""}`} onClick={onClick} title={off ? `Turn ${what} back on` : `Mute ${what}`} aria-pressed={off} aria-label={off ? `Unmute ${what}` : `Mute ${what}`}>
      {off ? <SpeakerSlash size={15} /> : <SpeakerHigh size={15} />}
    </button>
  );
}
