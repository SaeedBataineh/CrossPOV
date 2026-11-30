"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { List, X } from "@phosphor-icons/react";
import { DownloadButton } from "./DownloadButton";

const LINKS = [
  { href: "https://crosspov.com/demo", label: "Demo" },
  { href: "/privacy", label: "Privacy" },
];

/** Slim top bar: logo, a few links, Download. It firms up once you scroll; on phones the links fold into a menu. */
export function SiteNav() {
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  const path = usePathname();

  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 12);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  useEffect(() => setOpen(false), [path]);

  return (
    <header
      className={`fixed inset-x-0 top-0 z-40 transition-[background-color,border-color,backdrop-filter] duration-300 ${
        scrolled || open ? "border-b border-white/[0.06] bg-obsidian/85 backdrop-blur-md" : "border-b border-transparent"
      }`}
    >
      <nav aria-label="Site" className="mx-auto flex h-16 max-w-[1200px] items-center gap-f4 px-5 sm:px-8">
        <Link href="/" className="flex items-center gap-2.5 rounded-lg">
          <img src="/favicon.svg" alt="" width={21} height={21} />
          <span className="font-[family-name:var(--font-display)] text-[21px] font-extrabold uppercase tracking-[0.02em] text-white">CrossPOV</span>
        </Link>
        <ul className="hidden items-center gap-f3 md:flex">
          {LINKS.map((l) => (
            <li key={l.href}>
              <Link href={l.href} className="text-[13px] text-zinc-500 transition-colors hover:text-white">
                {l.label}
              </Link>
            </li>
          ))}
        </ul>
        <span className="flex-1" />
        <div className="hidden md:block">
          <DownloadButton size="sm" label="Download" />
        </div>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls="mobile-menu"
          aria-label={open ? "Close menu" : "Open menu"}
          className="grid size-10 place-items-center rounded-lg text-zinc-200 hover:bg-white/[0.06] md:hidden"
        >
          {open ? <X size={22} /> : <List size={22} />}
        </button>
      </nav>
      {open && (
        <div id="mobile-menu" className="border-t border-white/[0.06] px-5 pt-3 pb-6 md:hidden">
          <ul className="flex flex-col">
            {LINKS.map((l) => (
              <li key={l.href}>
                <Link href={l.href} onClick={() => setOpen(false)} className="block py-3 text-[17px] font-medium text-zinc-200">
                  {l.label}
                </Link>
              </li>
            ))}
          </ul>
          <div className="mt-4">
            <DownloadButton />
          </div>
        </div>
      )}
    </header>
  );
}
