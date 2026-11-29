import Link from "next/link";
import { MapImage } from "@/components/Art";

/** A wrong address, on a quiet map, with a way back. */
export default function NotFound() {
  return (
    <section className="relative isolate overflow-hidden pt-40 pb-32 text-center">
      <div className="absolute inset-0 -z-10" aria-hidden="true">
        <MapImage map="Breeze" sizes="100vw" className="opacity-30" />
        <div className="absolute inset-0 bg-gradient-to-b from-obsidian/40 to-obsidian" />
      </div>
      <h1 className="wide text-[clamp(2.4rem,7vw,5rem)]">Off the map</h1>
      <p className="mt-4 text-[16px] text-zinc-400">That page doesn&rsquo;t exist. Maybe the link was cut short.</p>
      <Link href="/" className="mt-8 inline-flex h-12 items-center rounded-xl bg-accent px-6 text-[15px] font-semibold text-white hover:bg-[#4fa9ff]">
        Back to CrossPOV
      </Link>
    </section>
  );
}
