"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CaretLeft, CornersOut, Pause, Play, SpeakerHigh } from "@phosphor-icons/react";
import { AgentImage, MapImage } from "./Art";
import { BrandIcon } from "./BrandIcon";

type View = "mine" | "theirs" | "both";

const LENGTH = 120;
/** Seconds along the 2:00 clip where you and streamer_two fought (green marks, as in the app's player). */
const FIGHTS = [14, 52, 61, 97];

const VIEWS: { id: View; label: string }[] = [
  { id: "mine", label: "Your view" },
  { id: "theirs", label: "streamer_two’s view" },
  { id: "both", label: "Side by side" },
];

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/**
 * The app's clip viewer for one fight, rebuilt here: the view switch, your
 * view and the streamer's view of the same moment, and the timeline with
 * fight markers. The switch and Play work; the frames are the match's map art.
 */
export function BothSides() {
  const [view, setView] = useState<View>("both");
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(52);

  // Play: the playhead runs at real speed (constant motion, so linear), looping at the end.
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = requestAnimationFrame(function tick(now) {
      const dt = (now - last) / 1000;
      last = now;
      setT((x) => (x + dt >= LENGTH ? 0 : x + dt));
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  return (
    <div className="panel p-3 sm:p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 pb-4">
        <span className="flex items-center gap-1.5 text-[13px] text-zinc-400">
          <CaretLeft size={14} aria-hidden /> Ascent <b className="text-win">14–8</b>
        </span>
        <span className="text-zinc-600" aria-hidden="true">/</span>
        <span className="text-[14px] font-semibold text-white">R9 · You killed them</span>
        <span className="flex-1" />
        <ViewSwitch value={view} onChange={setView} />
      </div>

      <div className={`grid gap-2 ${view === "both" ? "sm:grid-cols-2" : "grid-cols-1"}`}>
        {(view === "mine" || view === "both") && (
          <Frame key={`mine-${view}`} label="YOUR VIEW" crop="object-[38%_50%]" who={<><AgentImage agent="Jett" size={22} className="rounded-md" /> DemoPlayer · Jett</>} light playing={playing} />
        )}
        {(view === "theirs" || view === "both") && (
          <Frame
            key={`theirs-${view}`}
            label={<><BrandIcon name="twitch" size={11} /> streamer_two</>}
            crop="object-[64%_42%] scale-[1.25]"
            who={<><AgentImage agent="Raze" size={22} className="rounded-md" /> streamer_two · Raze</>}
            playing={playing}
          />
        )}
      </div>

      {/* Player controls, as in the app: play, time, the track with fight markers. */}
      <div className="mt-3 flex items-center gap-3 px-1">
        <button
          type="button"
          onClick={() => setPlaying((p) => !p)}
          aria-label={playing ? "Pause" : "Play"}
          className="press grid size-9 place-items-center rounded-lg text-white hover:bg-white/[0.06]"
        >
          {playing ? <Pause size={18} weight="fill" /> : <Play size={18} weight="fill" />}
        </button>
        <span className="w-[86px] text-[12.5px] text-zinc-300 tabular-nums">
          {clock(t)} <span className="text-zinc-600">/ {clock(LENGTH)}</span>
        </span>
        <div className="relative h-5 flex-1" aria-label="Fights with streamer_two at 0:14, 0:52, 1:01 and 1:37" role="img">
          <span className="absolute inset-x-0 top-2 h-1 rounded-full bg-white/10" />
          {/* Played part and playhead move by transform only. */}
          <span className="absolute inset-x-0 top-2 h-1 origin-left rounded-full bg-white" style={{ transform: `scaleX(${t / LENGTH})` }} />
          <span className="absolute inset-x-0 top-0.5 h-4" style={{ transform: `translateX(${(t / LENGTH) * 100}%)` }}>
            <span className="absolute top-0 -left-[1.5px] h-4 w-[3px] rounded-full bg-white shadow-[0_0_0_2px_#121215]" />
          </span>
          {FIGHTS.map((s) => {
            const hit = t >= s && t - s < 0.5;
            return (
              <span
                key={s}
                className={`absolute top-[5px] size-2.5 rounded-[3px] bg-win ring-2 ring-panel transition-[transform,box-shadow] duration-300 ease-[var(--ease-out)] ${
                  hit ? "shadow-[0_0_0_4px_rgba(48,209,88,0.35)]" : ""
                }`}
                style={{ left: `${(s / LENGTH) * 100}%`, transform: `translateX(-50%) scale(${hit ? 1.5 : 1})` }}
              />
            );
          })}
        </div>
        <SpeakerHigh size={17} className="text-zinc-400" aria-hidden />
        <CornersOut size={17} className="hidden text-zinc-400 sm:block" aria-hidden />
      </div>
    </div>
  );
}

/**
 * Segmented control with a sliding highlight. The active look lives on a copy
 * of the buttons revealed with clip-path, so colour and position change as one.
 */
function ViewSwitch({ value, onChange }: { value: View; onChange: (v: View) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [clip, setClip] = useState<string | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const el = box.current?.querySelector<HTMLElement>(`[data-view="${value}"]`);
      if (!el || !box.current) return;
      const w = box.current.offsetWidth;
      setClip(`inset(4px ${w - el.offsetLeft - el.offsetWidth}px 4px ${el.offsetLeft}px round 6px)`);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [value]);

  return (
    <div ref={box} role="tablist" aria-label="View" className="relative flex rounded-lg bg-white/[0.04] p-1 ring-1 ring-white/[0.06]">
      {VIEWS.map((v) => (
        <button
          key={v.id}
          type="button"
          role="tab"
          data-view={v.id}
          aria-selected={value === v.id}
          onClick={() => onChange(v.id)}
          className="rounded-md px-3 py-1.5 text-[12.5px] font-medium text-zinc-400 transition-colors duration-200 hover:text-white"
        >
          {v.label}
        </button>
      ))}
      {clip && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex rounded-lg bg-accent/20 p-1 shadow-[inset_0_0_0_1px_rgba(59,158,255,0.45)] transition-[clip-path] duration-[250ms] ease-[var(--ease-in-out)]"
          style={{ clipPath: clip }}
        >
          {VIEWS.map((v) => (
            <span key={v.id} className="rounded-md px-3 py-1.5 text-[12.5px] font-medium text-white">{v.label}</span>
          ))}
        </div>
      )}
    </div>
  );
}

function Frame({ label, crop, who, light, playing }: { label: React.ReactNode; crop: string; who: React.ReactNode; light?: boolean; playing: boolean }) {
  return (
    <div className="frame-in relative aspect-video overflow-hidden rounded-xl bg-raised">
      {/* While playing, the frame drifts very slightly, like footage; it holds still when paused. */}
      <div className={`absolute inset-0 transition-transform duration-[8000ms] ease-linear motion-reduce:transition-none ${playing ? "scale-[1.06] motion-reduce:scale-100" : "scale-100"}`}>
        <MapImage map="Ascent" sizes="(max-width: 640px) 100vw, 560px" className={crop} />
      </div>
      <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-black/25" />
      <span className={`absolute top-3 left-3 flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-bold tracking-[0.03em] ${light ? "bg-white text-zinc-950" : "bg-obsidian/85 text-white ring-1 ring-white/10"}`}>
        {label}
      </span>
      <span className="absolute bottom-3 left-3 flex items-center gap-2 text-[12.5px] font-medium text-white">{who}</span>
    </div>
  );
}
