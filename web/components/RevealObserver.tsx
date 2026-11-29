"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

/**
 * Arms the scroll reveals: marks the page as motion-ready, then reveals each
 * [data-reveal] element once, as it comes into view. Without this script
 * nothing is hidden. Elements already on screen reveal on the next frame.
 */
export function RevealObserver() {
  const path = usePathname();
  useEffect(() => {
    const root = document.documentElement;
    const items = [...document.querySelectorAll<HTMLElement>("[data-reveal]:not([data-visible])")];
    if (!("IntersectionObserver" in window)) return;
    root.dataset.motion = "on";
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          (e.target as HTMLElement).dataset.visible = "";
          io.unobserve(e.target);
        }
      },
      { rootMargin: "0px 0px -12% 0px", threshold: 0.08 },
    );
    items.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [path]);
  return null;
}
