/** The newest release from the CrossPOV server, or null when it can't be reached. Server-side. */
export async function latestVersion(): Promise<{ version: string; date: string } | null> {
  try {
    const res = await fetch("https://crosspov.com/api/version", { next: { revalidate: 300 }, signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const b = (await res.json()) as { version?: string; releasedAt?: string };
    if (!b.version) return null;
    const d = b.releasedAt ? new Date(b.releasedAt) : null;
    const date = d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
    return { version: b.version, date };
  } catch {
    return null;
  }
}
