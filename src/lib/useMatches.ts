import { useCallback, useEffect, useState } from "react";
import {
  checkMatchesNow,
  checkStreamersNow,
  onStreamersUpdated,
  streamerStates,
  type MatchStreamers,
  listMatches,
  matchesStatus,
  onMatchesStatus,
  onMatchFound,
  type MatchesStatus,
  type MatchSummary,
} from "./backend";

/** Matches saved by the desktop app, kept live as new ones are found. */
export function useMatches() {
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [status, setStatus] = useState<MatchesStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [streamers, setStreamers] = useState<Record<string, MatchStreamers>>({});

  const putStreamers = useCallback((s: MatchStreamers) => setStreamers((prev) => ({ ...prev, [s.matchId]: s })), []);

  useEffect(() => {
    let alive = true;
    const unlisten: Array<() => void> = [];
    listMatches().then((m) => alive && setMatches(m), () => {});
    matchesStatus().then((s) => alive && setStatus(s), () => {});
    // A match comes again once it's auto-clipped (with its note): update it where it is.
    onMatchFound((m) => setMatches((prev) => (prev.some((p) => p.id === m.id) ? prev.map((p) => (p.id === m.id ? m : p)) : [m, ...prev]))).then((u) => unlisten.push(u));
    onMatchesStatus((s) => setStatus(s)).then((u) => unlisten.push(u));
    streamerStates().then((all) => alive && setStreamers(Object.fromEntries(all.map((s) => [s.matchId, s]))), () => {});
    onStreamersUpdated(putStreamers).then((u) => unlisten.push(u));
    return () => {
      alive = false;
      unlisten.forEach((u) => u());
    };
  }, [putStreamers]);

  /** Re-checks one match for streamers now. */
  const checkStreamers = useCallback(
    async (matchId: string) => {
      putStreamers(await checkStreamersNow(matchId));
    },
    [putStreamers],
  );

  /** Asks the server now; errors land in `status.error`. */
  const checkNow = useCallback(async () => {
    setChecking(true);
    try {
      const m = await checkMatchesNow();
      // null: the latest was a deathmatch or skirmish, which aren't checked for.
      if (m) setMatches((prev) => (prev.some((p) => p.id === m.id) ? prev : [m, ...prev]));
    } catch {
      // The backend also reports the error through matches-status.
    } finally {
      setChecking(false);
    }
  }, []);

  /** Reads the saved matches again, e.g. after switching Riot accounts cleared them. */
  const reload = useCallback(() => {
    listMatches().then(setMatches, () => setMatches([]));
    streamerStates().then((all) => setStreamers(Object.fromEntries(all.map((s) => [s.matchId, s]))), () => setStreamers({}));
  }, []);

  return { matches, status, checking, checkNow, streamers, putStreamers, checkStreamers, reload };
}

export function matchTimeAgo(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const m = Math.round((now - t) / 60000);
  if (m < 60) return `${Math.max(1, m)} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}
