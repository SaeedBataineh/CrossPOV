import { useSyncExternalStore } from "react";

/** Moments you bookmarked in a clip (seconds), by clip path. Kept on this PC (localStorage). */
const KEY = "crosspov.bookmarks";
const listeners = new Set<() => void>();
let cache: Record<string, number[]> | null = null;
const NONE: number[] = [];

function read(): Record<string, number[]> {
  if (cache) return cache;
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    cache = v && typeof v === "object" ? (v as Record<string, number[]>) : {};
  } catch {
    cache = {};
  }
  return cache;
}

function write(next: Record<string, number[]>) {
  cache = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage blocked: bookmarks last until the app closes */
  }
  for (const l of listeners) l();
}

/** How close (seconds) a bookmark counts as "here". */
export const BOOKMARK_NEAR = 0.3;

/** Adds a bookmark at `t`, or removes the one already near it. Returns true when added. */
export function toggleBookmark(path: string, t: number): boolean {
  const all = read();
  const list = all[path] ?? [];
  const near = list.findIndex((b) => Math.abs(b - t) < BOOKMARK_NEAR);
  const next = near >= 0 ? list.filter((_, i) => i !== near) : [...list, Math.round(t * 100) / 100].sort((a, b) => a - b);
  const copy = { ...all };
  if (next.length) copy[path] = next;
  else delete copy[path];
  write(copy);
  return near < 0;
}

/** The bookmarks of one clip; re-renders when they change. */
export function useBookmarks(path: string | undefined): number[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => (path ? read()[path] ?? NONE : NONE),
    () => NONE,
  );
}
