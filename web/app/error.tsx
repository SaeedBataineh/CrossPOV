"use client";

import Link from "next/link";
import { ArrowClockwise, WarningCircle } from "@phosphor-icons/react";

/** Any page that fails to render: say so, and offer a retry and a way home. */
export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="mx-auto max-w-[560px] px-5 pt-36 pb-24 text-center">
      <WarningCircle size={44} weight="duotone" className="mx-auto text-loss" aria-hidden />
      <h1 className="wide mt-5 text-[30px]">This page didn&rsquo;t load</h1>
      <p className="mt-3 text-[15px] text-zinc-400">Something went wrong on our side. Try again, or head back to the start.</p>
      <div className="mt-7 flex justify-center gap-3">
        <button type="button" onClick={reset} className="flex h-11 items-center gap-2 rounded-xl bg-accent px-5 text-[14.5px] font-semibold text-white hover:bg-[#4fa9ff]">
          <ArrowClockwise size={17} weight="bold" aria-hidden /> Try again
        </button>
        <Link href="/" className="flex h-11 items-center rounded-xl px-5 text-[14.5px] font-medium text-zinc-200 ring-1 ring-white/12 hover:bg-white/[0.06]">
          Home
        </Link>
      </div>
    </div>
  );
}
