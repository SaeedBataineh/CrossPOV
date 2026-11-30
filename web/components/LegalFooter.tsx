import Link from "next/link";

/** Logo, links, and the Riot Games line every page must carry. */
export function LegalFooter() {
  return (
    <footer className="border-t border-white/[0.06]">
      <div className="mx-auto max-w-[1200px] px-5 py-f5 sm:px-8">
        <div className="flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
          <Link href="/" className="flex items-center gap-2.5">
            <img src="/favicon.svg" alt="" width={18} height={18} />
            <span className="font-[family-name:var(--font-display)] text-[19px] font-extrabold uppercase tracking-[0.02em] text-white">CrossPOV</span>
          </Link>
          <nav aria-label="Footer" className="flex flex-wrap gap-x-6 gap-y-2 text-[13px] text-zinc-500">
            <Link href="/get" className="hover:text-white">Download</Link>
            <a href="/demo" className="hover:text-white">Demo</a>
            <Link href="/privacy" className="hover:text-white">Privacy</Link>
            <a href="mailto:contact@crosspov.com" className="hover:text-white">contact@crosspov.com</a>
          </nav>
        </div>
        <p className="mt-f4 max-w-[80ch] text-[12px] leading-relaxed text-zinc-500">
          CrossPOV isn&rsquo;t endorsed by Riot Games and doesn&rsquo;t reflect the views or opinions of Riot Games or anyone
          officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are
          trademarks or registered trademarks of Riot Games, Inc. Twitch, YouTube and Kick are trademarks of their respective
          owners; CrossPOV is not affiliated with them.
        </p>
      </div>
    </footer>
  );
}
