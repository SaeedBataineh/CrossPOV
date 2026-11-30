import { ArrowRight, WindowsLogo } from "@phosphor-icons/react/dist/ssr";

/** The main action everywhere: the newest CrossPOV.exe from crosspov.com. */
export const DOWNLOAD_URL = "https://crosspov.com/download";
export const INSTALLER_URL = "https://crosspov.com/download/installer";

/** The one coloured thing on the page. Flat, no glow. */
export function DownloadButton({ label = "Download for Windows", size = "lg" }: { label?: string; size?: "sm" | "lg" }) {
  const lg = size === "lg";
  return (
    <a
      href={DOWNLOAD_URL}
      className={`press inline-flex items-center gap-f1 rounded-full bg-accent font-medium text-white hover:bg-[#2f8ff0] ${
        lg ? "h-[52px] px-f4 text-[15px]" : "h-[34px] px-f3 text-[13px]"
      }`}
    >
      <WindowsLogo size={lg ? 18 : 15} weight="fill" aria-hidden />
      {label}
    </a>
  );
}

/** The live demo Riot's reviewers use: the CrossPOV app in the browser, with sample data and a Riot ID lookup. */
export const DEMO_URL = "https://crosspov.com/demo";

/** Secondary action: a quiet text link. */
export function DemoButton() {
  return (
    <a href={DEMO_URL} className="group inline-flex items-center gap-f1 text-[15px] font-medium text-zinc-300 hover:text-white">
      Try the demo
      <ArrowRight size={15} aria-hidden className="transition-transform duration-200 group-hover:translate-x-0.5" />
    </a>
  );
}
