import { PlayCircle, WindowsLogo } from "@phosphor-icons/react/dist/ssr";

/** The main action everywhere: the newest CrossPOV.exe from crosspov.com. */
export const DOWNLOAD_URL = "https://crosspov.com/download";
export const INSTALLER_URL = "https://crosspov.com/download/installer";

export function DownloadButton({ label = "Download for Windows", size = "lg" }: { label?: string; size?: "sm" | "lg" }) {
  const lg = size === "lg";
  return (
    <a
      href={DOWNLOAD_URL}
      className={`press group inline-flex items-center gap-2.5 rounded-xl bg-accent font-semibold text-white shadow-[0_12px_36px_-10px_rgba(59,158,255,0.65),inset_0_1px_0_rgba(255,255,255,0.25)] hover:bg-[#4fa9ff] hover:shadow-[0_16px_44px_-10px_rgba(59,158,255,0.8),inset_0_1px_0_rgba(255,255,255,0.25)] ${
        lg ? "h-[52px] px-7 text-[15.5px]" : "h-10 px-4 text-[14px]"
      }`}
    >
      <WindowsLogo size={lg ? 20 : 17} weight="fill" aria-hidden />
      {label}
    </a>
  );
}

/** The live demo Riot's reviewers use: the CrossPOV app in the browser, with sample data and a Riot ID lookup. */
export const DEMO_URL = "https://crosspov.com/demo";

export function DemoButton({ size = "lg" }: { size?: "sm" | "lg" }) {
  const lg = size === "lg";
  return (
    <a
      href={DEMO_URL}
      className={`press group inline-flex items-center gap-2.5 rounded-xl bg-white/[0.06] font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] ring-1 ring-white/15 backdrop-blur-md hover:bg-white/[0.11] ${
        lg ? "h-[52px] px-6 text-[15.5px]" : "h-10 px-4 text-[14px]"
      }`}
    >
      <PlayCircle size={lg ? 20 : 17} weight="fill" className="text-accent-hi" aria-hidden />
      Try the demo
    </a>
  );
}
