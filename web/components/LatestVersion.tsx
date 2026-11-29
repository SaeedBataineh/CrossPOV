"use client";

import { useEffect, useState } from "react";

/**
 * The newest release, asked of the CrossPOV server in the browser, so the page
 * never shows the version that was current when it was built. Shows nothing
 * until it knows (or if it can't find out).
 */
export function LatestVersion({ prefix = " · v", withDate }: { prefix?: string; withDate?: boolean }) {
  const [v, setV] = useState<{ version: string; date: string } | null>(null);
  useEffect(() => {
    fetch("/api/version")
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { version?: string; releasedAt?: string } | null) => {
        if (!b?.version) return;
        const d = b.releasedAt ? new Date(b.releasedAt) : null;
        const date = d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
        setV({ version: b.version, date });
      })
      .catch(() => {});
  }, []);
  if (!v) return null;
  return <>{prefix}{v.version}{withDate && v.date ? `, released ${v.date}` : ""}</>;
}
