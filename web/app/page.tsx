import { BothSides } from "@/components/BothSides";
import { DemoButton, DownloadButton } from "@/components/DownloadButton";
import { LatestVersion } from "@/components/LatestVersion";

/*
 * One centred screen: the claim, the action, the proof (the player).
 * Sizes and gaps step by φ (see globals.css).
 */
export default function Home() {
  return (
    <section aria-labelledby="hero-title" className="mx-auto max-w-[1100px] px-5 pt-f7 pb-f6 text-center sm:px-8">
      <h1 id="hero-title" className="hero-in display text-[clamp(3.4rem,8vw,5.39rem)]">
        See your play from their side.
      </h1>
      <p className="hero-in mx-auto mt-f3 max-w-[44ch] text-[1.125rem] leading-[1.618] text-zinc-400" style={{ "--d": "100ms" } as React.CSSProperties}>
        CrossPOV clips your best moments and pairs them with the stream of anyone in your VALORANT match who was live on
        Twitch.
      </p>

      <div className="hero-in mt-f4 flex flex-col items-center gap-f2" style={{ "--d": "180ms" } as React.CSSProperties}>
        <div className="flex flex-wrap items-center justify-center gap-x-f4 gap-y-f2">
          <DownloadButton />
          <DemoButton />
        </div>
        <span className="text-[13px] text-zinc-400">
          Free<LatestVersion /> · Windows 10 and 11
        </span>
      </div>

      <div id="both-sides" className="preview-in mt-f5 scroll-mt-20 text-left">
        <BothSides />
      </div>
    </section>
  );
}
