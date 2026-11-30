import type { Metadata } from "next";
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
    <section aria-labelledby="dl-title" className="pt-f7 pb-f6">
      <div className="mx-auto max-w-[1200px] px-5 sm:px-8">
        <div className="hero-in max-w-[680px]">
          <h1 id="dl-title" className="display text-[clamp(2.618rem,6vw,4.236rem)]">Get CrossPOV</h1>
          <p className="mt-f3 max-w-[36ch] text-[1.125rem] text-zinc-400">One file, nothing to install. It updates itself.</p>
          <div className="mt-f4">
            <DownloadButton label="Download CrossPOV.exe" />
          </div>
          <p className="mt-f3 text-[13px] text-zinc-400">
            Free<LatestVersion withDate /> · Windows 10 and 11
          </p>

          <div className="mt-f5 space-y-f2 border-t border-white/[0.07] pt-f4 text-[14px] text-zinc-500">
            <p>
              Seeing &ldquo;Windows protected your PC&rdquo;? Click <b className="font-medium text-zinc-300">More info</b>, then{" "}
              <b className="font-medium text-zinc-300">Run anyway</b>. Windows shows this for new apps.
            </p>
            <p>
              Prefer a Start menu entry?{" "}
              <a href={INSTALLER_URL} className="text-zinc-300 underline decoration-zinc-600 hover:text-white hover:decoration-white">
                Get the installer
              </a>
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
