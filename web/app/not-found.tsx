import Link from "next/link";

/** A wrong address, with a way back. */
export default function NotFound() {
  return (
    <section className="mx-auto max-w-[680px] px-5 pt-f7 pb-f7 text-center">
      <h1 className="display text-[clamp(2.618rem,7vw,4.236rem)]">Off the map</h1>
      <p className="mt-f3 text-zinc-500">That page doesn&rsquo;t exist. Maybe the link was cut short.</p>
      <Link href="/" className="mt-f4 inline-flex h-[52px] items-center rounded-full bg-accent px-f4 text-[15px] font-medium text-white hover:bg-[#2f8ff0]">
        Back to CrossPOV
      </Link>
    </section>
  );
}
