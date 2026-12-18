// The always-on scoreboard scanner on the VPS: after a match, it says which
// live streams showed this match's score (and confirmed it in their VODs),
// which finds streamers whose Riot name doesn't match their channel.
//
// Requests are signed with SCANNER_KEY (HMAC-SHA256 over "<time>.<METHOD> <path>.<body>"),
// matching tools/scanner/api.py. The scanner is reached over plain HTTP, so
// both ways are also encrypted (AES-256-GCM, a key derived from SCANNER_KEY):
// nobody on the way can read which accounts belong to which streamers, or
// slip in an answer. Each answer is bound to its request, and the scanner
// refuses a request it has seen before. If the scanner is slow or down,
// streamer checks carry on without it.

import type { MatchSummary } from "./match.ts";

export interface ScannerEnv {
  /** e.g. http://<vps ip>:8787 */
  SCANNER_URL?: string;
  SCANNER_KEY?: string;
}

export interface ScannerStream {
  login: string;
  userId?: string;
  displayName?: string;
  /** Team id of the streamer in this match. */
  team: string;
  /** Their measured broadcast delay. */
  delaySec?: number | null;
  /** The agent their HUD showed, when the scanner could tell: names the player (agents are unique per team). */
  agent?: string;
  /** Live during the match but no saved VOD (and not recorded): nothing to clip, shown so the user knows. */
  noVod?: boolean;
  /** Where the match starts in their VOD (or recording), seconds. */
  vod?: { id: string; url: string; offsetSec: number };
  /** They save no VODs, but the VPS recorded their stream: a copy of the match's part. */
  recording?: { id: string; startMs: number; durationSec: number };
}

/** A recorded stream as a VOD the app downloads clips from (through this server). */
export function recordedVod(origin: string, s: ScannerStream): { id: string; url: string; startedAt: string; durationSec: number; offsetSec: number; live: false } | null {
  const r = s.recording;
  if (!r || !/^[0-9a-f]{32}$/.test(r.id) || !Number.isFinite(r.startMs) || !Number.isFinite(r.durationSec)) return null;
  return {
    id: `rec-${r.id}`,
    url: `${origin}/api/rec/${r.id}/index.m3u8`,
    startedAt: new Date(r.startMs).toISOString(),
    durationSec: r.durationSec,
    offsetSec: s.vod?.offsetSec ?? 0,
    live: false,
  };
}

/** Starts recording channels seen live in a match without saving VODs, for the next match against them. */
export async function scannerWatch(env: ScannerEnv, channels: { login: string; userId: string }[]): Promise<void> {
  if (!env.SCANNER_URL || !env.SCANNER_KEY || !channels.length) return;
  try {
    await call(env, "POST", "/watch/add", JSON.stringify({ channels: channels.slice(0, 20) }), 4000);
  } catch {
    // Best effort: added again at the next match they're in.
  }
}

/**
 * A live match's score so far, from the app: `start` (ms) and `d`, when each
 * round was decided (ms into the match) and by whom, as "61000a,152000e,...".
 * Null when it doesn't parse. No ids: the scanner only compares scores.
 */
export function parseLive(start: string | null, d: string | null, now = Date.now()): { startedAt: number; decided: { atMs: number; won: "ally" | "enemy" }[] } | null {
  const startedAt = Number(start);
  if (!Number.isSafeInteger(startedAt) || startedAt > now + 60_000 || startedAt < now - 3 * 3600_000) return null;
  const decided: { atMs: number; won: "ally" | "enemy" }[] = [];
  for (const part of (d ?? "").split(",").filter(Boolean).slice(0, 40)) {
    const m = /^(\d{1,8})([ae])$/.exec(part);
    if (!m) return null;
    decided.push({ atMs: Number(m[1]), won: m[2] === "a" ? "ally" : "enemy" });
  }
  return { startedAt, decided };
}

/** Passes a live score on to the scanner, which records streams showing it. Best effort. */
export async function scannerLive(env: ScannerEnv, live: NonNullable<ReturnType<typeof parseLive>>): Promise<string> {
  if (!env.SCANNER_URL || !env.SCANNER_KEY) return "off";
  try {
    const res = (await call(env, "POST", "/live", JSON.stringify(live), 4000)) as { status?: string };
    return res.status ?? "unknown";
  } catch {
    return "unreachable";
  }
}

/** A match recording's playlist or piece, from the VPS. Null for anything else. */
export async function scannerRecFile(env: ScannerEnv, id: string, file: string): Promise<Response | null> {
  if (!env.SCANNER_URL || !/^[0-9a-f]{32}$/.test(id) || !/^(index\.m3u8|seg_\d{9,11}\.ts)$/.test(file)) return null;
  const res = await fetch(`${env.SCANNER_URL.replace(/\/+$/, "")}/rec/${id}/${file}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) return null;
  return new Response(res.body, {
    headers: {
      "content-type": file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t",
      // A match's copy never changes.
      "cache-control": "public, max-age=86400, immutable",
    },
  });
}

export interface ScannerResult {
  status: "pending" | "done" | "off" | "error";
  streams: ScannerStream[];
}

const enc = new TextEncoder();

export async function sign(key: string, ts: string, method: string, path: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", k, enc.encode(`${ts}.${method} ${path}.${body}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The AES-256-GCM key for SCANNER_KEY: HMAC-SHA256(SCANNER_KEY, "crosspov-scanner-encryption-v1"). */
async function sealKey(key: string): Promise<CryptoKey> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const raw = await crypto.subtle.sign("HMAC", k, enc.encode("crosspov-scanner-encryption-v1"));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0));

/** base64(nonce ‖ ciphertext+tag) of `text`, tied to `aad`. */
export async function seal(key: string, text: string, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, await sealKey(key), enc.encode(text)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64(out);
}

/** The text `seal` made; throws if it was changed, or sealed for another `aad`. */
export async function unseal(key: string, blob: string, aad: string): Promise<string> {
  const bytes = unb64(blob);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: enc.encode(aad) }, await sealKey(key), bytes.slice(12));
  return new TextDecoder().decode(plain);
}

/** What each side ties a sealed request and its answer to. */
export const requestAad = (ts: string, method: string, path: string) => `req.${ts}.${method} ${path}`;
export const answerAad = (ts: string, signature: string) => `res.${ts}.${signature}`;

async function call(env: ScannerEnv, method: string, path: string, body = "", timeoutMs = 6000): Promise<unknown> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sealed = method === "POST" ? await seal(env.SCANNER_KEY!, body, requestAad(ts, method, path)) : "";
  const signature = await sign(env.SCANNER_KEY!, ts, method, path, sealed);
  const res = await fetch(env.SCANNER_URL!.replace(/\/+$/, "") + path, {
    method,
    body: method === "POST" ? sealed : undefined,
    headers: {
      "content-type": "text/plain",
      "x-crosspov-enc": "1",
      "x-crosspov-time": ts,
      "x-crosspov-signature": signature,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`scanner ${res.status}`);
  // Only a sealed answer to this very request counts.
  return JSON.parse(await unseal(env.SCANNER_KEY!, await res.text(), answerAad(ts, signature)));
}

/**
 * The match as the scanner needs it: the score timeline only, no player data.
 * `events`: rounds that ended with the whole losing team dead, and when. The
 * HUD score changes at exactly that moment, so the scanner can measure how far
 * a streamer's VOD is shifted from the match clock (agent select, stream delay).
 */
export function scannerMatch(m: MatchSummary): {
  id: string;
  startedAt: number;
  lengthMs: number;
  teams: string[];
  rounds: { startMs: number; winner: string | null }[];
  events: { decidedMs: number; round: number }[];
} | null {
  const startedAt = Date.parse(m.startedAt);
  const teams = m.teams.map((t) => t.id).slice(0, 2);
  const timed = m.rounds.filter((r) => r.startMs != null);
  const rounds = timed.map((r) => ({ startMs: r.startMs as number, winner: r.winner }));
  if (Number.isNaN(startedAt) || teams.length !== 2 || rounds.length < 4) return null; // deathmatch etc.: no round score to match
  return { id: m.id, startedAt, lengthMs: m.lengthMs, teams, rounds, events: eliminations(m, timed.map((r) => r.index)) };
}

/** (time, position in `order`) of rounds the winners decided by killing the whole other team. */
export function eliminations(m: MatchSummary, order: number[]): { decidedMs: number; round: number }[] {
  const teamOf = new Map(m.players.map((p) => [p.puuid, p.team]));
  const size = (team: string) => m.players.filter((p) => p.team === team).length;
  const out: { decidedMs: number; round: number }[] = [];
  m.rounds.forEach((r) => {
    const pos = order.indexOf(r.index);
    if (pos < 0 || !r.winner) return;
    const loser = m.teams.find((t) => t.id !== r.winner)?.id;
    if (!loser) return;
    const deaths = m.kills.filter((k) => k.round === r.index && teamOf.get(k.victim) === loser);
    if (new Set(deaths.map((k) => k.victim)).size >= size(loser) && deaths.length) {
      out.push({ decidedMs: Math.max(...deaths.map((k) => k.atMs)), round: pos });
    }
  });
  return out.slice(0, 40);
}

/**
 * Each player's team, agent and death times (no names or ids), so the scanner
 * can tell from a VOD's HUD which player a stream was, and read it only while
 * the whole team was alive (a dead player spectates a teammate).
 */
export function scannerLineup(m: MatchSummary): { team: string; agent: string; deathsMs: number[] }[] {
  return m.players.slice(0, 12).map((p) => ({
    team: p.team,
    agent: p.agent,
    deathsMs: m.kills.filter((k) => k.victim === p.puuid).map((k) => k.atMs).slice(0, 40),
  }));
}

/** The player a scanner find was: the one on its team playing the agent its HUD showed. */
export function playerForStream(m: MatchSummary, s: ScannerStream): string | null {
  if (!s.agent) return null;
  const norm = (a: string) => a.toLowerCase().replace(/[^a-z0-9]/g, "");
  const hits = m.players.filter((p) => p.team === s.team && norm(p.agent) === norm(s.agent!));
  return hits.length === 1 ? hits[0].puuid : null;
}

export async function scannerStreams(env: ScannerEnv, m: MatchSummary): Promise<ScannerResult> {
  if (!env.SCANNER_URL || !env.SCANNER_KEY) return { status: "off", streams: [] };
  const body = scannerMatch(m);
  if (!body) return { status: "done", streams: [] };
  try {
    const r = (await call(env, "POST", "/match", JSON.stringify({ ...body, lineup: scannerLineup(m) }))) as { status?: string; streams?: ScannerStream[] };
    const streams = (r.streams ?? [])
      .filter((s) => typeof s.login === "string" && /^[a-z0-9_]{3,25}$/i.test(s.login) && typeof s.team === "string")
      .map((s) => (typeof s.agent === "string" && s.agent.length <= 32 ? s : { ...s, agent: undefined }));
    return { status: r.status === "done" ? "done" : "pending", streams };
  } catch {
    return { status: "error", streams: [] };
  }
}

export async function scannerHealth(env: ScannerEnv): Promise<unknown> {
  if (!env.SCANNER_URL || !env.SCANNER_KEY) return false;
  try {
    return await call(env, "GET", "/health", "", 4000);
  } catch (err) {
    return { ok: false, error: String(err).slice(0, 120) };
  }
}

export type VerifyVerdict = "pending" | "match" | "otherTeam" | "different" | "unknown" | "off";

export interface VerifyResult {
  verdict: VerifyVerdict;
  /** How many seconds later than the match clock things happen in their VOD (measured), else null. */
  delaySec?: number | null;
}

/**
 * mode "check" (a channel linked by hand): does their VOD show this match's
 * score, from `team`'s side, and how shifted is it? mode "shift" (found by
 * name, so surely in the match): only measure the shift.
 */
export async function scannerVerify(env: ScannerEnv, m: MatchSummary, login: string, team: string, mode: "check" | "shift" = "check"): Promise<VerifyResult> {
  if (!env.SCANNER_URL || !env.SCANNER_KEY) return { verdict: "off" };
  const body = scannerMatch(m);
  if (!body) return { verdict: "unknown" }; // deathmatch etc.: no round score to read
  try {
    const r = (await call(env, "POST", "/verify", JSON.stringify({ ...body, login, team, mode }))) as { status?: string; verdict?: string; shiftSec?: number | null };
    if (r.status !== "done") return { verdict: "pending" };
    const verdict = (["match", "otherTeam", "different", "unknown"] as const).find((v) => v === r.verdict) ?? "unknown";
    const shift = typeof r.shiftSec === "number" && r.shiftSec >= 0 && r.shiftSec <= 300 ? r.shiftSec : null;
    return { verdict, delaySec: shift };
  } catch {
    return { verdict: "unknown" }; // scanner down: don't block the link
  }
}

// ---- Streamer accounts: Riot account -> Twitch channel, kept on the VPS ----

export interface KnownLink {
  puuid: string;
  login: string;
  userId?: string;
  kind: "main" | "smurf";
  /** How it was found: "name" (named like the player), "scoreboard", "submitted". Missing from an older VPS. */
  source?: string;
}

/** Saved Twitch channels of these players (mains and smurfs). Empty if the VPS isn't set up or answers slowly. */
export async function scannerLinks(env: ScannerEnv, puuids: string[]): Promise<Map<string, KnownLink>> {
  const out = new Map<string, KnownLink>();
  if (!env.SCANNER_URL || !env.SCANNER_KEY || !puuids.length) return out;
  try {
    const r = (await call(env, "POST", "/links/lookup", JSON.stringify({ puuids: puuids.slice(0, 20) }), 4000)) as { links?: KnownLink[] };
    for (const l of r.links ?? []) {
      if (typeof l.puuid === "string" && typeof l.login === "string" && /^[a-z0-9_]{3,25}$/.test(l.login)) out.set(l.puuid, l);
    }
  } catch {
    // The VPS being down never stops streamer checks; name matching still works.
  }
  return out;
}

/** Saves links the server has checked (live under that name, or a VOD whose scoreboard showed the match). */
export async function scannerSaveLinks(env: ScannerEnv, links: (KnownLink & { source: string })[]): Promise<void> {
  if (!env.SCANNER_URL || !env.SCANNER_KEY || !links.length) return;
  try {
    await call(env, "POST", "/links/save", JSON.stringify({ links: links.slice(0, 20) }), 4000);
  } catch {
    // Best effort: the link is found again next time.
  }
}

/**
 * Drops saved links that were wrong: a channel saved only because it's named
 * like the player, seen streaming another game while that player played this
 * match. The VPS only ever drops a link saved from a name.
 */
export async function scannerForgetLinks(env: ScannerEnv, links: { puuid: string; login: string; proven?: boolean }[]): Promise<void> {
  if (!env.SCANNER_URL || !env.SCANNER_KEY || !links.length) return;
  try {
    await call(env, "POST", "/links/forget", JSON.stringify({ links: links.slice(0, 20) }), 4000);
  } catch {
    // Best effort: it's refused again (and forgotten) at the next check.
  }
}
