import { ArrowCircleUp, Broadcast, FilmSlate, FilmStrip, GearSix, House, Info, type Icon } from "@phosphor-icons/react";
import { isDesktop, retryUpdate, type UpdateStatus } from "../lib/backend";
import { Logo } from "./Icons";

export type Page = "home" | "clips" | "editor" | "streamers" | "settings";

const NAV: { id: Page; label: string; Icon: Icon }[] = [
  { id: "home", label: "Home", Icon: House },
  { id: "clips", label: "Clips", Icon: FilmStrip },
  { id: "editor", label: "Editor", Icon: FilmSlate },
  { id: "streamers", label: "Streamers", Icon: Broadcast },
  { id: "settings", label: "Settings", Icon: GearSix },
];

const item =
  "group relative flex w-[60px] flex-col items-center gap-1 rounded-xl border-0 bg-transparent py-2 text-[11.5px] font-semibold no-underline outline-none transition-[background-color,color,transform] duration-150 ease-out active:scale-[0.95] focus-visible:ring-2 focus-visible:ring-[#3b9eff]";
const idle = "text-[#a1a1aa] hover:bg-white/[0.05] hover:text-white";
const active = "bg-[#3b9eff]/[0.14] text-white";

function NavItem({ page, id, label, Icon, onNavigate }: { page: Page; id: Page; label: string; Icon: Icon; onNavigate: (p: Page) => void }) {
  const on = page === id;
  return (
    <button type="button" className={`${item} ${on ? active : idle}`} aria-current={on ? "page" : undefined} onClick={() => onNavigate(id)}>
      <Icon size={22} weight={on ? "fill" : "regular"} aria-hidden className={on ? "text-[#6ab7ff]" : undefined} />
      <span>{label}</span>
    </button>
  );
}

/** Medal-style thin sidebar: the mark at the top, the pages, and an Update button at the bottom when a new version is ready. */
export function Sidebar({ page, update, onNavigate }: { page: Page; update: UpdateStatus | null; onNavigate: (p: Page) => void }) {
  return (
    <nav aria-label="Main" className="flex min-h-0 w-[76px] flex-col items-center gap-1.5 overflow-y-auto border-r border-[#222225] bg-[#0f0f11] pt-3.5 pb-3">
      <span className="mb-3 grid size-11 place-items-center" title="CrossPOV">
        <Logo size={28} />
      </span>
      {NAV.map((n) => (
        <NavItem key={n.id} page={page} {...n} onNavigate={onNavigate} />
      ))}
      <span className="flex-1" />
      {update?.state === "waiting" && (
        <button
          type="button"
          className={`${item} mb-1 bg-[#3b9eff]/[0.14] text-[#6ab7ff] hover:bg-[#3b9eff]/[0.22] hover:text-white`}
          title={`v${update.version} is available. Click to install now (CrossPOV restarts), or it installs by itself once no game is open.`}
          onClick={() => void retryUpdate()}
        >
          <span className="relative">
            <ArrowCircleUp size={22} weight="fill" aria-hidden />
            <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-[#3b9eff] ring-2 ring-[#0f0f11]" aria-hidden />
          </span>
          <span>Update</span>
        </button>
      )}
      {!isDesktop && (
        <a className={`${item} ${idle}`} href="/">
          <Info size={22} aria-hidden />
          <span>About</span>
        </a>
      )}
    </nav>
  );
}
