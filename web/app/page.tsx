import { Cpu, Lightning, ShieldCheck, SlidersHorizontal, Timer } from "@phosphor-icons/react/dist/ssr";
import { AgentImage, MapImage } from "@/components/Art";
import { AppHome } from "@/components/AppHome";
import { BothSides } from "@/components/BothSides";
import { BrandIcon } from "@/components/BrandIcon";
import { DemoButton, DownloadButton } from "@/components/DownloadButton";
import { latestVersion } from "@/lib/api";

export default async function Home() {
  const latest = await latestVersion();
  const meta = `Free${latest ? ` · v${latest.version}` : ""} · Windows 10 and 11`;

  return (
    <>
      {/* Hero: the offer and the action over the map, the app beneath it. */}
      <section aria-labelledby="hero-title" className="relative isolate overflow-hidden pt-32 pb-16 sm:pt-40">
        <div className="absolute inset-0 -z-10" aria-hidden="true">
          <div className="backdrop-in absolute inset-0"><MapImage map="Ascent" sizes="100vw" priority className="object-[50%_35%] opacity-45" /></div>
          <div className="absolute inset-0 bg-[radial-gradient(70%_60%_at_50%_30%,rgba(9,9,11,0.35),#09090b_80%)]" />
          <div className="absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-b from-transparent to-obsidian" />
        </div>

        <div className="mx-auto max-w-[1200px] px-5 text-center sm:px-8">
          <h1 id="hero-title" className="wide text-[clamp(2.4rem,7.4vw,6rem)]">
            <span className="hero-in block" style={{ "--y": "28px", "--b": "8px", "--t": "750ms" } as React.CSSProperties}>Your play.</span>
            <span className="hero-in block text-accent-hi" style={{ "--y": "28px", "--b": "8px", "--t": "750ms", "--d": "110ms" } as React.CSSProperties}>Their view.</span>
          </h1>
          <p className="hero-in mx-auto mt-6 max-w-[52ch] text-[17px] leading-relaxed text-zinc-300" style={{ "--y": "14px", "--t": "650ms", "--d": "230ms" } as React.CSSProperties}>
            Press F9 in any game to save the moment. In VALORANT, CrossPOV also gets the same fight from anyone in your match who
            was live on Twitch.
          </p>
          <div className="hero-in mt-8 flex flex-col items-center gap-3" style={{ "--y": "10px", "--t": "600ms", "--d": "310ms" } as React.CSSProperties}>
            <div className="flex flex-wrap justify-center gap-3">
              <DownloadButton />
              <DemoButton />
            </div>
            <p className="text-[13px] text-zinc-500">{meta} · Demo runs in your browser</p>
          </div>

          <div className="preview-in mx-auto mt-14 max-w-[1080px]">
            <AppHome />
            <p className="mt-3 text-[12px] text-zinc-600">The CrossPOV app, with sample matches</p>
          </div>
        </div>
      </section>

      {/* Both sides of the fight: the one thing no other clipper does. */}
      <section id="both-sides" aria-labelledby="both-title" className="scroll-mt-20 py-20 sm:py-28">
        <div className="mx-auto max-w-[1200px] px-5 sm:px-8">
          <div data-reveal className="grid items-end gap-6 lg:grid-cols-[1.1fr_1fr]">
            <h2 id="both-title" className="wide text-[clamp(2rem,4.8vw,3.6rem)]">Both sides of the fight</h2>
            <p className="max-w-[48ch] text-[16px] leading-relaxed text-zinc-400 lg:justify-self-end">
              After every match, CrossPOV finds who was streaming, works out your fights with them from the match data, and
              downloads just those seconds of their broadcast. Your clip and theirs, lined up.
            </p>
          </div>

          <div data-reveal className="mt-10" style={{ "--y": "40px", "--d": "60ms" } as React.CSSProperties}>
            <BothSides />
          </div>

          <ol className="mt-6 grid gap-4 md:grid-cols-3">
            <li data-reveal className="panel panel-hover p-5" style={{ "--y": "20px", "--d": "0ms" } as React.CSSProperties}>
              <span className="inline-flex items-center gap-2 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-[13px] font-semibold text-white ring-1 ring-white/10">
                <kbd className="rounded bg-white/15 px-1.5 font-sans text-[12px]">F9</kbd> Clip saved
              </span>
              <h3 className="mt-4 text-[16px] font-semibold text-white">You save the moment</h3>
              <p className="mt-1.5 text-[14px] leading-relaxed text-zinc-400">One key keeps the last 15 to 120 seconds, sound included, without leaving the game.</p>
            </li>
            <li data-reveal className="panel panel-hover p-5" style={{ "--y": "20px", "--d": "90ms" } as React.CSSProperties}>
              <span className="inline-flex items-center gap-2 rounded-full bg-twitch/15 py-1 pr-3 pl-1 text-[13px] font-semibold text-white ring-1 ring-twitch/30">
                <AgentImage agent="Raze" size={22} className="rounded-full" />
                streamer_two was live
              </span>
              <h3 className="mt-4 text-[16px] font-semibold text-white">It finds who was live</h3>
              <p className="mt-1.5 text-[14px] leading-relaxed text-zinc-400">Every player is checked for a Twitch channel that was broadcasting when the match started.</p>
            </li>
            <li data-reveal className="panel panel-hover p-5" style={{ "--y": "20px", "--d": "160ms" } as React.CSSProperties}>
              <span className="flex items-center gap-3 text-[13px] font-semibold text-white">
                downloading 1/2
                <span className="relative h-1.5 w-28 overflow-hidden rounded-full bg-white/10">
                  <span className="absolute inset-y-0 left-0 w-1/2 rounded-full bg-accent" />
                </span>
              </span>
              <h3 className="mt-4 text-[16px] font-semibold text-white">Their side arrives</h3>
              <p className="mt-1.5 text-[14px] leading-relaxed text-zinc-400">Only your fights are cut from their public VOD. Subscriber-only VODs are skipped.</p>
            </li>
          </ol>

          <p data-reveal style={{ "--y": "0px", "--d": "200ms" } as React.CSSProperties} className="mt-8 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-[13.5px] text-zinc-400">
            <span className="flex items-center gap-2"><BrandIcon name="valorant" size={16} /> VALORANT</span>
            <span className="flex items-center gap-2"><BrandIcon name="twitch" size={16} /> Twitch</span>
            <span className="flex items-center gap-2 text-zinc-500"><BrandIcon name="youtube" size={16} /> YouTube soon</span>
            <span className="flex items-center gap-2 text-zinc-500"><BrandIcon name="kick" size={16} /> Kick soon</span>
          </p>
        </div>
      </section>

      {/* Performance and specs. */}
      <section id="specs" aria-labelledby="specs-title" className="scroll-mt-20 border-t border-white/[0.05] bg-[linear-gradient(180deg,#0c0c0f,#09090b)] py-20 sm:py-28">
        <div className="mx-auto max-w-[1200px] px-5 sm:px-8">
          <h2 id="specs-title" data-reveal className="wide text-[clamp(2rem,4.8vw,3.6rem)]">Built light.<br />Plays fair.</h2>

          <div className="mt-12 grid gap-4 md:grid-cols-2">
            <article data-reveal className="panel panel-hover p-6" style={{ "--y": "24px", "--d": "0ms" } as React.CSSProperties}>
              <Cpu size={26} weight="duotone" className="text-accent-hi" aria-hidden />
              <h3 className="mt-4 text-[18px] font-semibold text-white">Your graphics card does the work</h3>
              <p className="mt-2 text-[14.5px] leading-relaxed text-zinc-400">
                Records with NVIDIA NVENC, AMD AMF or Intel Quick Sync, picked automatically, so the game keeps its frames. Falls back
                to the CPU if a driver refuses.
              </p>
              <p className="mt-5 flex items-center gap-5" aria-label="NVIDIA, AMD and Intel">
                <BrandIcon name="nvidia" size={28} />
                <BrandIcon name="amd" size={40} color="#f4f4f5" />
                <BrandIcon name="intel" size={36} />
              </p>
            </article>

            <article data-reveal className="panel panel-hover p-6" style={{ "--y": "24px", "--d": "80ms" } as React.CSSProperties}>
              <SlidersHorizontal size={26} weight="duotone" className="text-accent-hi" aria-hidden />
              <h3 className="mt-4 text-[18px] font-semibold text-white">Only the sound you want</h3>
              <p className="mt-2 text-[14.5px] leading-relaxed text-zinc-400">
                Per-app audio: by default only the game is recorded. Add Discord or your mic, each with its own volume and track.
              </p>
              <ul className="mt-5 space-y-2.5 text-[12.5px]" aria-label="Example mix">
                {[
                  { n: "VALORANT", v: 100 },
                  { n: "Discord", v: 70 },
                  { n: "Microphone", v: 85 },
                ].map((a) => (
                  <li key={a.n} className="grid grid-cols-[88px_1fr_40px] items-center gap-3">
                    <span className="text-zinc-300">{a.n}</span>
                    <span className="relative h-1.5 rounded-full bg-white/10">
                      <span className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${a.v}%` }} />
                    </span>
                    <span className="text-right text-zinc-500 tabular-nums">{a.v}%</span>
                  </li>
                ))}
              </ul>
            </article>

            <article data-reveal className="panel panel-hover p-6" style={{ "--y": "24px", "--d": "140ms" } as React.CSSProperties}>
              <Timer size={26} weight="duotone" className="text-accent-hi" aria-hidden />
              <h3 className="mt-4 text-[18px] font-semibold text-white">Always the last moments</h3>
              <p className="mt-2 text-[14.5px] leading-relaxed text-zinc-400">
                A replay buffer runs while you play. Press F9 and the clip includes the moment you pressed it.
              </p>
              <div className="mt-5 inline-flex rounded-lg bg-white/[0.04] p-1 text-[12.5px] ring-1 ring-white/[0.06]" aria-label="Clip length options">
                {["15 s", "30 s", "60 s", "120 s"].map((s) => (
                  <span key={s} className={`rounded-md px-3 py-1.5 font-medium ${s === "60 s" ? "bg-accent/15 text-white ring-1 ring-accent/40" : "text-zinc-400"}`}>{s}</span>
                ))}
              </div>
            </article>

            <article data-reveal className="panel panel-hover p-6" style={{ "--y": "24px", "--d": "180ms" } as React.CSSProperties}>
              <ShieldCheck size={26} weight="duotone" className="text-win" aria-hidden />
              <h3 className="mt-4 text-[18px] font-semibold text-white">Never touches the game</h3>
              <p className="mt-2 text-[14.5px] leading-relaxed text-zinc-400">
                CrossPOV never reads game memory, injects code or talks to the game client. It only records your screen. Your PC
                never contacts Riot or Twitch directly.
              </p>
              <p className="mt-5 flex items-center gap-2 text-[13px] text-zinc-300">
                <Lightning size={15} weight="fill" className="text-win" aria-hidden /> Clips stay on your PC, never uploaded
              </p>
            </article>
          </div>

          <div data-reveal style={{ "--y": "16px" } as React.CSSProperties} className="mt-4 overflow-hidden rounded-2xl ring-1 ring-white/[0.06]">
            <table className="w-full text-left text-[14px]">
              <caption className="sr-only">System requirements and specs</caption>
              <tbody className="divide-y divide-white/[0.05]">
                {[
                  ["System", "Windows 10 or 11, 64-bit"],
                  ["Video", "GPU encoding (NVENC, AMF, Quick Sync), CPU fallback"],
                  ["Clip length", "15 to 120 seconds, any hotkey"],
                  ["Audio", "Per-app capture on Windows 10 version 2004 and newer; mic on its own track"],
                  ["Streamer clips", "VALORANT, from Twitch. YouTube and Kick soon"],
                  ["Price", "Free. Updates itself"],
                ].map(([k, v]) => (
                  <tr key={k} className="bg-panel/60">
                    <th scope="row" className="w-[34%] px-5 py-3.5 font-medium text-zinc-500 sm:w-[24%]">{k}</th>
                    <td className="px-5 py-3.5 text-zinc-200">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Close: one last, plain ask. */}
      <section aria-labelledby="close-title" className="relative isolate overflow-hidden py-24 text-center sm:py-32">
        <div className="absolute inset-0 -z-10" aria-hidden="true">
          <div data-reveal style={{ "--y": "0px" } as React.CSSProperties} className="absolute inset-0"><MapImage map="Lotus" sizes="100vw" className="object-[50%_40%] opacity-30" /></div>
          <div className="absolute inset-0 bg-gradient-to-b from-obsidian via-obsidian/40 to-obsidian" />
        </div>
        <div className="mx-auto max-w-[1200px] px-5 sm:px-8">
          <h2 id="close-title" data-reveal style={{ "--y": "32px" } as React.CSSProperties} className="wide text-[clamp(2.2rem,6vw,4.8rem)]">See every fight<br />from both sides</h2>
          <div data-reveal style={{ "--y": "12px", "--d": "120ms" } as React.CSSProperties} className="mt-9 flex flex-col items-center gap-3">
            <div className="flex flex-wrap justify-center gap-3">
              <DownloadButton />
              <DemoButton />
            </div>
            <p className="text-[13px] text-zinc-500">{meta} · Demo runs in your browser</p>
          </div>
        </div>
      </section>
    </>
  );
}
