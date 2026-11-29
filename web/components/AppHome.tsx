import { Broadcast, CaretDown, FilmStrip, GearSix, House, MagnifyingGlass, Sword, User } from "@phosphor-icons/react/dist/ssr";
import { AgentImage, MapImage } from "./Art";
import { BrandIcon } from "./BrandIcon";

/**
 * The CrossPOV app's Home screen (0.10), rebuilt in the page so it stays sharp
 * at any size: the rail, a match with its clip tiles, and the side panel.
 * Sample data, labelled as such underneath.
 */

type Tile = { title: string; meta: string; len: string; you?: boolean; them?: string; crop: string };

const TILES: Tile[] = [
  { title: "R3 · they killed you", meta: "Their side · streamer_two", len: "2:00", them: "streamer_two", crop: "object-[20%_40%]" },
  { title: "R9 · you killed them", meta: "Both sides · streamer_two", len: "2:00", you: true, them: "THEM", crop: "object-[50%_45%]" },
  { title: "R14 · they killed you", meta: "Their side · streamer_two", len: "2:00", them: "streamer_two", crop: "object-[75%_35%]" },
  { title: "R17 · you killed them", meta: "Both sides · streamer_one", len: "1:48", you: true, them: "THEM", crop: "object-[35%_60%]" },
  { title: "Ascent · 19:42", meta: "Saved with your hotkey", len: "1:00", you: true, crop: "object-[60%_70%]" },
  { title: "Ascent · 20:01", meta: "Saved with your hotkey", len: "1:00", you: true, crop: "object-[88%_55%]" },
];

function ClipTile({ t }: { t: Tile }) {
  const both = t.you && t.them;
  return (
    <div className="min-w-0">
      <div className="relative aspect-video overflow-hidden rounded-lg bg-raised ring-1 ring-white/[0.06]">
        {both ? (
          <div className="absolute inset-0 grid grid-cols-2 gap-px bg-obsidian">
            <div className="relative"><MapImage map="Ascent" sizes="160px" className={t.crop} /></div>
            <div className="relative"><MapImage map="Ascent" sizes="160px" className={`${t.crop} scale-125`} /></div>
          </div>
        ) : (
          <MapImage map="Ascent" sizes="240px" className={t.crop} />
        )}
        {t.you && <span className="absolute top-1.5 left-1.5 rounded bg-white px-1.5 py-0.5 text-[8px] font-bold text-zinc-950">YOU</span>}
        {t.them && (
          <span className="absolute top-1.5 right-1.5 flex items-center gap-1 rounded bg-obsidian/85 px-1.5 py-0.5 text-[8px] font-bold text-white">
            <BrandIcon name="twitch" size={7} />
            {t.them}
          </span>
        )}
        <span className="absolute right-1.5 bottom-1.5 rounded bg-black/70 px-1 py-0.5 text-[8px] font-semibold text-white">{t.len}</span>
      </div>
      <p className="mt-1.5 truncate text-[9.5px] font-semibold text-white">{t.title}</p>
      <p className="truncate text-[8.5px] text-zinc-500">{t.meta}</p>
    </div>
  );
}

export function AppHome() {
  return (
    <div className="panel overflow-hidden p-0 text-left" role="img" aria-label="The CrossPOV app's Home screen: an Ascent match won 14 to 8, with six clips including the streamer's side of four fights">
      <div className="flex">
        {/* Rail */}
        <div className="hidden w-[64px] shrink-0 flex-col items-center gap-4 border-r border-white/[0.05] bg-[#0b0b0e] py-4 sm:flex" aria-hidden="true">
          <img src="/favicon.svg" alt="" width={22} height={22} />
          {[
            { I: House, l: "Home", on: true },
            { I: FilmStrip, l: "Clips" },
            { I: Broadcast, l: "Streamers" },
          ].map(({ I, l, on }) => (
            <span key={l} className={`flex flex-col items-center gap-1 text-[8px] font-medium ${on ? "text-white" : "text-zinc-500"}`}>
              <I size={16} weight={on ? "fill" : "regular"} className={on ? "text-accent" : ""} />
              {l}
            </span>
          ))}
          <span className="flex-1" />
          <GearSix size={15} className="text-zinc-500" />
        </div>

        <div className="min-w-0 flex-1" aria-hidden="true">
          {/* Top bar */}
          <div className="flex h-10 items-center gap-3 border-b border-white/[0.05] px-4">
            <span className="text-[11px] font-bold text-white">Home</span>
            <span className="hidden h-6 w-[38%] items-center gap-1.5 truncate rounded-md bg-white/[0.04] px-2 text-[8.5px] text-zinc-500 ring-1 ring-white/[0.06] sm:flex">
              <MagnifyingGlass size={10} className="shrink-0" /> Search maps, agents, players, streamers
            </span>
            <span className="flex-1" />
            <span className="flex items-center gap-1.5 text-[8px] font-bold tracking-[0.06em] text-win uppercase">
              <span className="size-1.5 rounded-full bg-win" /> Recording · VALORANT
            </span>
            <span className="hidden items-center gap-1 rounded-md bg-white/[0.04] px-1.5 py-1 text-[8.5px] font-semibold text-white ring-1 ring-white/[0.06] sm:flex">
              <span className="rounded bg-white/10 px-1">F9</span> Clip 60s <CaretDown size={8} />
            </span>
          </div>

          <div className="flex gap-3 p-3 sm:p-4">
            <div className="min-w-0 flex-1">
              {/* Tabs */}
              <div className="mb-3 flex gap-4 border-b border-white/[0.05] text-[9px] font-semibold">
                <span className="flex items-center gap-1 border-b-2 border-accent pb-2 text-white shadow-[0_6px_10px_-8px_rgba(59,158,255,0.9)]"><Sword size={10} weight="fill" className="text-accent" />All matches</span>
                <span className="flex items-center gap-1 pb-2 text-zinc-500"><BrandIcon name="twitch" size={9} color="currentColor" />With streamers <span className="rounded bg-white/10 px-1">2</span></span>
                <span className="flex items-center gap-1 pb-2 text-zinc-500"><User size={10} />My clips only</span>
              </div>

              {/* Match card */}
              <div className="rounded-xl bg-white/[0.02] ring-1 ring-white/[0.06]">
                <div className="flex items-center gap-3 p-2.5">
                  <div className="relative">
                    <div className="relative h-9 w-16 overflow-hidden rounded-md"><MapImage map="Ascent" sizes="64px" /></div>
                    <AgentImage agent="Jett" size={18} className="absolute -right-1.5 -bottom-1.5 rounded-full ring-2 ring-panel" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-[11px] font-bold text-white">Ascent <span className="font-medium text-zinc-500">Jett</span></p>
                    <p className="text-[8px] text-zinc-500">Competitive · 1 h ago · 37 min</p>
                  </div>
                  <span className="flex-1" />
                  <div className="text-center">
                    <p className="text-[12px] font-bold text-white">14–8</p>
                    <p className="text-[7px] font-bold tracking-[0.08em] text-win">WIN</p>
                  </div>
                  <div className="hidden text-center sm:block">
                    <p className="text-[12px] font-bold text-white">25 / 14 / 4</p>
                    <p className="text-[7px] font-bold tracking-[0.08em] text-zinc-500">K / D / A</p>
                  </div>
                  <span className="hidden items-center gap-1 rounded-full bg-twitch/15 py-0.5 pr-2 pl-0.5 text-[8px] font-semibold text-white ring-1 ring-twitch/30 md:flex">
                    <AgentImage agent="Raze" size={14} className="rounded-full" />
                    <AgentImage agent="Reyna" size={14} className="-ml-1.5 rounded-full" />
                    2 streamers
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2.5 border-t border-white/[0.05] p-2.5 sm:grid-cols-3">
                  {TILES.map((t, i) => (
                    <div key={t.title} className={i >= 4 ? "hidden sm:block" : ""}>
                      <ClipTile t={t} />
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Side panel */}
            <div className="hidden w-[30%] shrink-0 space-y-2.5 lg:block">
              <div className="grid grid-cols-2 rounded-xl bg-white/[0.02] ring-1 ring-white/[0.06]">
                <div className="p-2.5">
                  <p className="text-[7px] font-bold tracking-[0.08em] text-zinc-500">SAVED CLIPS</p>
                  <p className="mt-1 text-[18px] font-bold text-white">14</p>
                </div>
                <div className="border-l border-white/[0.05] p-2.5">
                  <p className="text-[7px] font-bold tracking-[0.08em] text-zinc-500">STREAMER MATCHES</p>
                  <p className="mt-1 text-[18px] font-bold text-white">2</p>
                </div>
              </div>
              <div className="rounded-xl bg-white/[0.02] p-2.5 ring-1 ring-white/[0.06]">
                <p className="text-[9.5px] font-bold text-white">Recent clips</p>
                <ul className="mt-2 space-y-2">
                  {["R17 · You killed them", "R14 · They killed you", "R9 · You killed them", "R3 · They killed you"].map((c, i) => (
                    <li key={c} className="flex items-center gap-2">
                      <span className="relative h-6 w-10 shrink-0 overflow-hidden rounded"><MapImage map="Ascent" sizes="40px" className={["object-[20%_40%]", "object-[75%_35%]", "object-[50%_45%]", "object-[35%_60%]"][i]} /></span>
                      <span className="min-w-0">
                        <span className="block truncate text-[8.5px] font-semibold text-white">{c}</span>
                        <span className="block text-[7.5px] text-zinc-500">{i % 2 ? "streamer_two" : "streamer_one"}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
