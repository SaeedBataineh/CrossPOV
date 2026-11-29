import type { Metadata } from "next";
import { ArrowsClockwise, HardDrives, Package, ShieldWarning } from "@phosphor-icons/react/dist/ssr";
import { MapImage } from "@/components/Art";
import { AppHome } from "@/components/AppHome";
import { DownloadButton, INSTALLER_URL } from "@/components/DownloadButton";
import { LatestVersion } from "@/components/LatestVersion";
import { PREVIEW } from "@/lib/preview";

export const metadata: Metadata = {
  title: "Download",
  description: "Get CrossPOV for Windows 10 and 11. One free file, nothing to install, updates itself.",
  openGraph: { type: "website", siteName: "CrossPOV", title: "Download CrossPOV for Windows", description: "One free file, nothing to install, updates itself.", url: "/get", images: [PREVIEW] },
  twitter: { card: "summary_large_image", title: "Download CrossPOV for Windows", description: "One free file, nothing to install, updates itself.", images: [PREVIEW] },
};

export default function Download() {
  return (
    <>
      <section aria-labelledby="dl-title" className="relative isolate overflow-hidden pt-32 pb-14 sm:pt-40">
        <div className="absolute inset-0 -z-10" aria-hidden="true">
          <div className="backdrop-in absolute inset-0"><MapImage map="Split" sizes="100vw" priority className="object-[50%_40%] opacity-35" /></div>
          <div className="absolute inset-0 bg-gradient-to-b from-obsidian/30 via-obsidian/70 to-obsidian" />
        </div>
        <div className="mx-auto grid max-w-[1200px] items-center gap-12 px-5 sm:px-8 lg:grid-cols-[1fr_1.05fr]">
          <div className="hero-in" style={{ "--y": "20px", "--t": "700ms" } as React.CSSProperties}>
            <h1 id="dl-title" className="wide text-[clamp(2.3rem,5.4vw,4.4rem)]">Get<br />CrossPOV</h1>
            <p className="mt-5 max-w-[42ch] text-[16.5px] leading-relaxed text-zinc-300">
              One file, nothing to install. It unpacks what it needs on first run and updates itself.
            </p>
            <div className="mt-8">
              <DownloadButton label="Download CrossPOV.exe" />
            </div>
            <p className="mt-4 text-[13px] text-zinc-500">
              Newest version<LatestVersion prefix=": " withDate /> · Free · Windows 10 and 11
            </p>
            <p className="mt-6 text-[14px] text-zinc-400">
              Prefer a Start menu entry and an uninstaller?{" "}
              <a href={INSTALLER_URL} className="font-medium text-accent-hi underline decoration-accent-hi/30 hover:decoration-accent-hi">
                Get the installer
              </a>
            </p>
          </div>
          <div className="preview-in">
            <AppHome />
          </div>
        </div>
      </section>

      <section aria-labelledby="facts-title" className="mx-auto max-w-[1200px] px-5 pb-20 sm:px-8">
        <h2 id="facts-title" className="sr-only">Before you run it</h2>
        <div className="grid gap-4 md:grid-cols-[1.3fr_1fr]">
          <div data-reveal className="panel panel-hover flex gap-4 p-6">
            <ShieldWarning size={26} weight="duotone" className="shrink-0 text-amber-300" aria-hidden />
            <div>
              <h3 className="text-[17px] font-semibold text-white">&ldquo;Windows protected your PC&rdquo;?</h3>
              <p className="mt-1.5 text-[14.5px] leading-relaxed text-zinc-400">
                Click <b className="text-zinc-100">More info</b>, then <b className="text-zinc-100">Run anyway</b>. Windows shows this
                for new apps. CrossPOV only records your screen, like OBS.
              </p>
            </div>
          </div>
          <ul data-reveal style={{ "--d": "90ms" } as React.CSSProperties} className="panel panel-hover divide-y divide-white/[0.05] p-0 text-[14.5px]">
            {[
              { Icon: HardDrives, text: "Windows 10 or 11, 64-bit" },
              { Icon: Package, text: "Recorder and downloader included" },
              { Icon: ArrowsClockwise, text: "Updates itself when VALORANT is closed" },
            ].map(({ Icon, text }) => (
              <li key={text} className="flex items-center gap-3 px-5 py-4 text-zinc-300">
                <Icon size={19} weight="duotone" className="text-accent-hi" aria-hidden />
                {text}
              </li>
            ))}
          </ul>
        </div>
      </section>
    </>
  );
}
