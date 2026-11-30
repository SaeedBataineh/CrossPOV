"use client";

import Link from "next/link";
import { ArrowClockwise, WarningCircle } from "@phosphor-icons/react";

/** Any page that fails to render: say so, and offer a retry and a way home. */
export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="mx-auto max-w-[560px] px-5 pt-36 pb-24 text-center">
      <WarningCircle size={34} className="mx-auto text-zinc-500" aria-hidden />
      <h1 className="heading mt-f3 text-[1.618rem]">This page didn&rsquo;t load</h1>
      <p className="mt-3 text-[15px] text-zinc-400">Something went wrong on our side. Try again, or head back to the start.</p>
      <div className="mt-7 flex justify-center gap-3">
        <button type="button" onClick={reset} className="flex h-11 items-center gap-2 rounded-full bg-accent px-f3 text-[14px] font-medium text-white hover:bg-[#2f8ff0]">
          <ArrowClockwise size={17} weight="bold" aria-hidden /> Try again
        </button>
        <Link href="/" className="flex h-11 items-center px-f3 text-[14px] font-medium text-zinc-300 hover:text-white">
          Home
        </Link>
      </div>
    </div>
  );
}
