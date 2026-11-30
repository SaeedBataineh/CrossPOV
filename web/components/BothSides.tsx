"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pause, Play, SpeakerHigh, SpeakerSlash } from "@phosphor-icons/react";
import { BrandIcon } from "./BrandIcon";

type View = "mine" | "theirs" | "both";

/**
 * A real fight, used with the players' permission: wtfslump's flick (you) and
 * grimm's stream (twitch.tv/grimm) with his face cam. His stream shows the same
 * frames 3.47 s later (matched frame by frame), so the cuts are offset by that
 * and play in step: 3.2 s each.
 */
const LENGTH = 3.2;
/** The two kills on the shared track (s), read off the kill banner. */
const KILLS = [1.2, 1.5];

const CLIPS = {
  mine: { src: "/clips/you.mp4", poster: "/clips/you.webp", who: <>wtfslump <BrandIcon name="twitch" size={12} /></> },
  theirs: { src: "/clips/them.mp4", poster: "/clips/them.webp", who: <>grimm <BrandIcon name="twitch" size={12} /></> },
};

const VIEWS: { id: View; label: string }[] = [
  { id: "mine", label: "Your view" },
  { id: "theirs", label: "Their view" },
  { id: "both", label: "Side by side" },
];

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/**
 * The app's clip viewer for one fight: the view switch, your view and the
 * streamer's view of the same moment, and a shared track. The two videos play
 * and pause together; the first one drives the clock.
 */
export function BothSides() {
  const [view, setView] = useState<View>("both");
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const [sound, setSound] = useState(false);
  const mine = useRef<HTMLVideoElement>(null);
  const theirs = useRef<HTMLVideoElement>(null);

  // Start muted and looping, unless the visitor asked for less motion.
  useEffect(() => {
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) setPlaying(true);
  }, []);

  useEffect(() => {
    for (const v of [mine.current, theirs.current]) {
      if (!v) continue;
      if (playing) v.play().catch(() => setPlaying(false));
      else v.pause();
    }
  }, [playing]);

  // Sound (off until asked for, so the clips can autoplay): one track at a time,
  // the view you're watching; side by side plays grimm's, where the reaction is.
  useEffect(() => {
    if (mine.current) mine.current.muted = !(sound && view === "mine");
    if (theirs.current) theirs.current.muted = !(sound && view !== "mine");
  }, [sound, view]);

  // The clock follows the first video; at each loop the second is pulled back in step.
  useEffect(() => {
    let raf = requestAnimationFrame(function tick() {
      const a = mine.current;
      const b = theirs.current;
      if (a) {
        setT(a.currentTime);
        if (b && Math.abs(b.currentTime - a.currentTime) > 0.25) b.currentTime = a.currentTime;
      }
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  const show = (id: "mine" | "theirs") => view === id || view === "both";

  return (
    <div className="overflow-hidden">
      <div className="flex justify-center pb-f2">
        <ViewSwitch value={view} onChange={setView} />
      </div>

      <div className={`grid gap-f1 ${view === "both" ? "sm:grid-cols-2" : "grid-cols-1"}`}>
        {(["mine", "theirs"] as const).map((id) => (
          <div key={id} className={`relative aspect-[1.618] overflow-hidden rounded-[13px] bg-raised ${show(id) ? "" : "hidden"}`}>
            <video
              ref={id === "mine" ? mine : theirs}
              src={CLIPS[id].src}
              poster={CLIPS[id].poster}
              muted
              loop
              playsInline
              preload="metadata"
              aria-label={id === "mine" ? "wtfslump's view of the fight" : "grimm's stream of the same fight"}
              className="absolute inset-0 size-full object-cover"
            />
            {CLIPS[id].who && (
              <>
                <div className="absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/60 to-transparent" />
                <span className="absolute bottom-f2 left-f2 flex items-center gap-f1 text-[13px] font-medium text-white">{CLIPS[id].who}</span>
              </>
            )}
          </div>
        ))}
      </div>

      {/* Play, time, and the shared track with the fight marked. */}
      <div className="mt-f2 flex items-center gap-f2">
        <button
          type="button"
          onClick={() => setPlaying((p) => !p)}
          aria-label={playing ? "Pause" : "Play"}
          className="press grid size-9 place-items-center rounded-full text-white hover:bg-white/[0.06]"
        >
          {playing ? <Pause size={17} weight="fill" /> : <Play size={17} weight="fill" />}
        </button>
        <span className="w-[84px] text-[13px] text-zinc-400 tabular-nums">
          {clock(t)} <span className="text-zinc-500">/ {clock(LENGTH)}</span>
        </span>
        <div className="pointer-events-none relative h-5 flex-1 overflow-hidden" aria-label="Two kills, at 1.2 and 1.5 seconds" role="img">
          <span className="absolute inset-x-0 top-2 h-[3px] rounded-full bg-white/10" />
          {/* Played part and playhead move by transform only. */}
          <span className="absolute inset-x-0 top-2 h-[3px] origin-left rounded-full bg-white/70" style={{ transform: `scaleX(${Math.min(t / LENGTH, 1)})` }} />
          <span className="absolute inset-x-0 top-0.5 h-4" style={{ transform: `translateX(${Math.min(t / LENGTH, 1) * 100}%)` }}>
            <span className="absolute top-0 -left-[1px] h-4 w-[2px] rounded-full bg-white" />
          </span>
          {KILLS.map((s) => {
            const hit = t >= s && t - s < 0.5;
            return (
              <span
                key={s}
                className="absolute top-[5px] size-[9px] rounded-full bg-white ring-[3px] ring-obsidian transition-transform duration-300 ease-[var(--ease-out)]"
                style={{ left: `${(s / LENGTH) * 100}%`, transform: `translateX(-50%) scale(${hit ? 1.5 : 1})` }}
              />
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => {
            // Turning sound on starts the fight from the top, so the reaction is heard in full.
            if (!sound) {
              for (const v of [mine.current, theirs.current]) if (v) v.currentTime = 0;
              setPlaying(true);
            }
            setSound((v) => !v);
          }}
          aria-label={sound ? "Mute" : "Turn sound on"}
          aria-pressed={sound}
          className="press grid size-9 place-items-center rounded-full text-zinc-300 hover:bg-white/[0.06] hover:text-white"
        >
          {sound ? <SpeakerHigh size={17} /> : <SpeakerSlash size={17} />}
        </button>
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
      setClip(`inset(4px ${w - el.offsetLeft - el.offsetWidth}px 4px ${el.offsetLeft}px round 999px)`);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [value]);

  return (
    <div ref={box} role="tablist" aria-label="View" className="relative flex rounded-full bg-white/[0.04] p-1">
      {VIEWS.map((v) => (
        <button
          key={v.id}
          type="button"
          role="tab"
          data-view={v.id}
          aria-selected={value === v.id}
          onClick={() => onChange(v.id)}
          className="rounded-full px-3 py-1 text-[13px] text-zinc-500 transition-colors duration-200 hover:text-white"
        >
          {v.label}
        </button>
      ))}
      {clip && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex rounded-full bg-white/[0.1] p-1 transition-[clip-path] duration-[250ms] ease-[var(--ease-in-out)]"
          style={{ clipPath: clip }}
        >
          {VIEWS.map((v) => (
            <span key={v.id} className="rounded-full px-3 py-1 text-[13px] text-white">{v.label}</span>
          ))}
        </div>
      )}
    </div>
  );
}
