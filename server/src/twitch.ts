// Finding which players in a match were streaming on Twitch while it was
// played. Uses Twitch's official Helix API with an app token (client
// credentials); the client id and secret are Worker secrets.

import type { MatchPlayer, MatchSummary } from "./match.ts";

export interface TwitchEnv {
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  /** Test overrides. */
  TWITCH_API_BASE?: string;
  TWITCH_AUTH_BASE?: string;
  TWITCH_GQL_BASE?: string;
}

export interface StreamerVod {
  id: string;
  url: string;
  /** When the stream (and so the VOD) started. */
  startedAt: string;
  durationSec: number;
  /** Seconds into the VOD at which the match started. */
  offsetSec: number;
  /** True while the stream is still live (the VOD is still growing). */
  live: boolean;
}

export interface StreamerResult {
  puuid: string;
  name: string;
  tag: string;
  /** `avatar`: their Twitch profile picture (a small one, on Twitch's image server). */
  channel: { id: string; login: string; displayName: string; avatar?: string };
  /** The VOD covering the match, or null if they were live but don't save VODs. */
  vod: StreamerVod | null;
  /** Game category if they're live right now. */
  liveGame: string | null;
  /** Found only by one word of their Riot name: the server checks their VOD shows this match. */
  byWord?: boolean;
}

export class TwitchError extends Error {}

// ---- names ----

/**
 * Twitch logins a Riot name could correspond to, best guess first.
 * "TTV Salt_Boran" -> ["ttvsalt_boran", "salt_boran", "saltboran"].
 */
export function loginCandidates(riotName: string): string[] {
  const base = riotName
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, "");
  const cleaned = base.replace(/[^a-z0-9_]/g, "");
  const stripped = cleaned.replace(/^(ttv|twitch)_?/, "").replace(/_?(ttv|twitch)$/, "");
  const out: string[] = [];
  for (const c of [cleaned, stripped, stripped.replace(/_/g, "")]) {
    if (/^[a-z0-9_]{4,25}$/.test(c) && !out.includes(c)) out.push(c);
  }
  return out;
}

/**
 * Weaker guesses: the single words of a multi-word Riot name ("SEN TenZ" ->
 * ["tenz"]), for streamers whose Riot name adds a team tag or a word to their
 * channel name. Words shorter than 5 letters are too common to try.
 */
export function wordCandidates(riotName: string): string[] {
  const words = riotName
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[\s.-]+/)
    .map((w) => w.replace(/[^a-z0-9_]/g, ""));
  if (words.filter(Boolean).length < 2) return [];
  const full = loginCandidates(riotName);
  return [...new Set(words)].filter((w) => /^[a-z0-9_]{5,25}$/.test(w) && !/^(ttv|twitch)$/.test(w) && !full.includes(w));
}

/** A player's account is a streamer's main when its Riot name is (a form of) the channel name. */
export function isMainAccount(riotName: string, login: string): boolean {
  return loginCandidates(riotName).includes(login.toLowerCase());
}

/** "3h2m1s" -> 10921 */
export function parseTwitchDuration(d: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(d.trim());
  if (!m) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

// ---- Helix ----

interface Token {
  value: string;
  expires: number;
}
let cachedToken: Token | null = null;

async function appToken(env: TwitchEnv): Promise<string> {
  if (cachedToken && cachedToken.expires > Date.now() + 60_000) return cachedToken.value;
  const q = new URLSearchParams({
    client_id: env.TWITCH_CLIENT_ID ?? "",
    client_secret: env.TWITCH_CLIENT_SECRET ?? "",
    grant_type: "client_credentials",
  });
  const res = await fetch(`${env.TWITCH_AUTH_BASE ?? "https://id.twitch.tv"}/oauth2/token`, { method: "POST", body: q });
  if (!res.ok) throw new TwitchError(`Twitch rejected the app credentials (${res.status}).`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, expires: Date.now() + body.expires_in * 1000 };
  return body.access_token;
}

/** For tests: forget the cached token. */
export function resetTwitchToken() {
  cachedToken = null;
}

async function helix<T>(env: TwitchEnv, path: string, params: [string, string][]): Promise<T[]> {
  const token = await appToken(env);
  const url = `${env.TWITCH_API_BASE ?? "https://api.twitch.tv"}/helix/${path}?${new URLSearchParams(params)}`;
  const res = await fetch(url, { headers: { "Client-Id": env.TWITCH_CLIENT_ID ?? "", Authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    resetTwitchToken();
    throw new TwitchError("Twitch token expired, try again.");
  }
  if (res.status === 429) throw new TwitchError("Twitch is rate limiting us, try again in a minute.");
  if (!res.ok) throw new TwitchError(`Twitch error (${res.status}).`);
  return ((await res.json()) as { data: T[] }).data ?? [];
}

interface HUser {
  id: string;
  login: string;
  display_name: string;
  profile_image_url?: string;
}

/** A small version of a Twitch profile picture, or undefined if it isn't one. */
export function twitchAvatar(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.hostname !== "static-cdn.jtvnw.net" || !u.pathname.startsWith("/jtv_user_pictures/")) return undefined;
    // Pictures come in sizes named in the file: "...-300x300.png" -> "...-70x70.png".
    u.pathname = u.pathname.replace(/-\d+x\d+(\.\w+)$/, "-70x70$1");
    return u.toString();
  } catch {
    return undefined;
  }
}
interface HStream {
  user_id: string;
  game_name: string;
  started_at: string;
  id: string;
}
interface HVideo {
  id: string;
  url: string;
  created_at: string;
  duration: string;
  type: string;
  stream_id: string | null;
}

/** Was this VOD recording when the match started? Allows a minute of slack. */
export function vodCovers(v: { startMs: number; durationSec: number }, matchStartMs: number): boolean {
  return v.startMs <= matchStartMs + 60_000 && v.startMs + v.durationSec * 1000 >= matchStartMs;
}

// ---- what game was on stream ----

/**
 * A channel named like a player may be someone else entirely (a "deku"
 * streaming Deadlock while a "deku" played VALORANT), so we look at what was
 * on stream during the match. Helix doesn't say which game a VOD was, so this
 * asks Twitch's own GraphQL API, which its website uses: a VOD's game and,
 * when the streamer switched games, a chapter per game.
 */
const GQL_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko"; // Twitch's public web client id

export interface VodGames {
  game: string | null;
  /** Empty unless the stream had more than one game. */
  chapters: { startSec: number; durationSec: number; game: string | null }[];
}

interface GVideo {
  game?: { name?: string } | null;
  moments?: { edges?: { node?: { positionMilliseconds?: number; durationMilliseconds?: number; details?: { game?: { name?: string } | null } | null } }[] } | null;
}

/** Games of these VODs, by id. Ones Twitch didn't answer for are missing; never throws. */
export async function vodGames(env: TwitchEnv, ids: string[]): Promise<Map<string, VodGames>> {
  const out = new Map<string, VodGames>();
  const safe = [...new Set(ids)].filter((id) => /^[\w-]{1,30}$/.test(id)).slice(0, 20);
  if (!safe.length) return out;
  const fields =
    "game { name } moments(momentRequestType: VIDEO_CHAPTER_MARKERS, types: [GAME_CHANGE], first: 50) " +
    "{ edges { node { positionMilliseconds durationMilliseconds details { ... on GameChangeMomentDetails { game { name } } } } } }";
  const query = `{ ${safe.map((id, i) => `v${i}: video(id: ${JSON.stringify(id)}) { ${fields} }`).join(" ")} }`;
  try {
    const res = await fetch(`${env.TWITCH_GQL_BASE ?? "https://gql.twitch.tv"}/gql`, {
      method: "POST",
      headers: { "Client-Id": GQL_CLIENT_ID, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return out;
    const data = ((await res.json()) as { data?: Record<string, GVideo | null> }).data ?? {};
    safe.forEach((id, i) => {
      const v = data[`v${i}`];
      if (!v) return;
      out.set(id, {
        game: v.game?.name ?? null,
        chapters: (v.moments?.edges ?? [])
          .map((e) => e.node)
          .filter((n): n is NonNullable<typeof n> => !!n && typeof n.positionMilliseconds === "number")
          .map((n) => ({ startSec: n.positionMilliseconds! / 1000, durationSec: (n.durationMilliseconds ?? 0) / 1000, game: n.details?.game?.name ?? null })),
      });
    });
  } catch {
    // Unknown, not wrong: the callers decide what an unknown game means.
  }
  return out;
}

/** The games on a VOD between `fromSec` and `toSec` (seconds into it). */
export function gamesBetween(v: VodGames, fromSec: number, toSec: number): (string | null)[] {
  if (!v.chapters.length) return [v.game];
  // A chapter with no length is the one still running (a live stream).
  return v.chapters.filter((c) => c.startSec < toSec && (c.durationSec <= 0 || c.startSec + c.durationSec > fromSec)).map((c) => c.game);
}

export type GameVerdict = "valorant" | "other" | "unknown";

/** VALORANT if it was among the games, "other" if only other games were, else unknown. */
export function gameVerdict(games: (string | null | undefined)[]): GameVerdict {
  const named = games.filter((g): g is string => !!g && g.trim() !== "");
  if (!named.length) return "unknown";
  return named.some((g) => g.trim().toLowerCase() === "valorant") ? "valorant" : "other";
}

/** A channel that was live during the match but not streaming VALORANT then. */
export interface WrongGame {
  puuid: string;
  login: string;
  verdict: GameVerdict;
}

/**
 * Players in `match` (except `excludePuuid`, the requester) who were
 * streaming VALORANT on Twitch when it was played.
 *
 * `known`: channels saved for players earlier, checked first. `trusted`:
 * players whose saved channel was confirmed some other way than its name
 * (its VOD showed the match, or the user linked it): those count unless the
 * stream was plainly another game. Every other channel, found only because
 * it's named like the player, must have been streaming VALORANT.
 * Channels turned down for their game are added to `wrongGame`.
 */
export async function findStreamers(
  env: TwitchEnv,
  match: MatchSummary,
  excludePuuid?: string,
  known?: Map<string, string>,
  trusted?: Set<string>,
  wrongGame?: WrongGame[],
): Promise<StreamerResult[]> {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) throw new TwitchError("Server is missing its Twitch credentials.");
  const matchStart = Date.parse(match.startedAt);
  if (Number.isNaN(matchStart)) return [];

  // 1. Which candidate logins exist? One call for everyone (max 100 logins).
  // A channel already saved for a player (their main or a smurf) goes first.
  const byLogin = new Map<string, MatchPlayer>();
  const savedLogin = new Map<string, string>();
  for (const p of match.players) {
    if (p.puuid === excludePuuid) continue;
    const saved = known?.get(p.puuid);
    if (saved && !byLogin.has(saved)) {
      byLogin.set(saved, p);
      savedLogin.set(p.puuid, saved);
    }
  }
  for (const p of match.players) {
    if (p.puuid === excludePuuid) continue;
    for (const login of loginCandidates(p.name)) if (!byLogin.has(login)) byLogin.set(login, p);
  }
  // Single words last: whole names (everyone's) come first in the 100-login call.
  const wordLogins = new Set<string>();
  for (const p of match.players) {
    if (p.puuid === excludePuuid) continue;
    for (const login of wordCandidates(p.name)) {
      if (!byLogin.has(login)) {
        byLogin.set(login, p);
        wordLogins.add(login);
      }
    }
  }
  if (byLogin.size === 0) return [];
  const users = await helix<HUser>(env, "users", [...byLogin.keys()].slice(0, 100).map((l) => ["login", l]));

  // One channel per player: the first candidate (best guess) that exists.
  // A player whose whole name is a channel may also have a word that is one:
  // that's tried too if the first wasn't streaming this match.
  const chosen = new Map<string, HUser>();
  const fallback = new Map<string, HUser>();
  for (const [login, player] of byLogin) {
    const user = users.find((u) => u.login.toLowerCase() === login);
    if (!user) continue;
    if (!chosen.has(player.puuid)) chosen.set(player.puuid, user);
    else if (wordLogins.has(login) && !fallback.has(player.puuid)) fallback.set(player.puuid, user);
  }
  if (chosen.size === 0) return [];

  const trustedNow = new Set([...chosen].filter(([puuid, u]) => trusted?.has(puuid) && savedLogin.get(puuid) === u.login.toLowerCase()).map(([puuid]) => puuid));
  const found = await checkChannels(env, match, chosen, matchStart, trustedNow, wrongGame);
  const second = new Map([...fallback].filter(([puuid]) => !found.some((r) => r.puuid === puuid)));
  if (second.size) found.push(...(await checkChannels(env, match, second, matchStart, new Set(), wrongGame)));
  return found.map((r) => (wordLogins.has(r.channel.login.toLowerCase()) && !trustedNow.has(r.puuid) ? { ...r, byWord: true } : r));
}

/** Keeps the chosen channels whose broadcast covered the match start, streaming VALORANT. */
async function checkChannels(
  env: TwitchEnv,
  match: MatchSummary,
  chosen: Map<string, HUser>,
  matchStart: number,
  trusted: Set<string>,
  wrongGame?: WrongGame[],
): Promise<StreamerResult[]> {
  // 2. Who is live right now (one call).
  const live = await helix<HStream>(env, "streams", [...chosen.values()].map((u) => ["user_id", u.id]));

  // 3. For each channel, a past broadcast (VOD) covering the match start.
  const timed: { puuid: string; user: HUser; stream: HStream | null; vod: { v: HVideo; startMs: number; durationSec: number } | undefined }[] = [];
  for (const [puuid, user] of chosen) {
    const stream = live.find((s) => s.user_id === user.id) ?? null;
    const videos = await helix<HVideo>(env, "videos", [["user_id", user.id], ["type", "archive"], ["first", "10"]]);
    const vod = videos
      .map((v) => ({ v, startMs: Date.parse(v.created_at), durationSec: parseTwitchDuration(v.duration) }))
      .find((x) => vodCovers(x, matchStart));
    const liveSinceBeforeMatch = stream !== null && Date.parse(stream.started_at) <= matchStart + 60_000;
    if (!vod && !liveSinceBeforeMatch) continue; // Not streaming during this match.
    timed.push({ puuid, user, stream, vod });
  }
  if (!timed.length) return [];

  // 4. What was on stream during the match (one call for every VOD).
  const games = await vodGames(env, timed.flatMap((t) => (t.vod ? [t.vod.v.id] : [])));
  const lengthSec = Math.max(match.lengthMs, 0) / 1000;

  const results: StreamerResult[] = [];
  for (const { puuid, user, stream, vod } of timed) {
    const player = match.players.find((p) => p.puuid === puuid)!;
    const offsetSec = vod ? Math.round((matchStart - vod.startMs) / 1000) : 0;
    const liveIsThisVod = stream !== null && (!vod || vod.v.stream_id === stream.id);
    const info = vod ? games.get(vod.v.id) : undefined;
    let verdict = gameVerdict(info ? gamesBetween(info, offsetSec, offsetSec + lengthSec) : liveIsThisVod ? [stream!.game_name] : []);
    if (verdict === "unknown" && !trusted.has(puuid)) {
      // Last resort for a name match: the channel's current (or last) game.
      verdict = gameVerdict([await channelGame(env, user.id)]);
    }
    const ok = trusted.has(puuid) ? verdict !== "other" : verdict === "valorant";
    if (!ok) {
      wrongGame?.push({ puuid, login: user.login.toLowerCase(), verdict });
      continue;
    }
    results.push({
      puuid,
      name: player.name,
      tag: player.tag,
      channel: { id: user.id, login: user.login, displayName: user.display_name, avatar: twitchAvatar(user.profile_image_url) },
      vod: vod
        ? {
            id: vod.v.id,
            url: vod.v.url,
            startedAt: vod.v.created_at,
            durationSec: vod.durationSec,
            offsetSec,
            live: stream !== null && vod.v.stream_id === stream.id,
          }
        : null,
      liveGame: stream?.game_name ?? null,
    });
  }
  return results;
}

/** The game a channel is set to now (or last streamed), or null if Twitch won't say. */
async function channelGame(env: TwitchEnv, userId: string): Promise<string | null> {
  try {
    const [c] = await helix<{ game_name?: string }>(env, "channels", [["broadcaster_id", userId]]);
    return c?.game_name || null;
  } catch {
    return null;
  }
}

/** A channel's id, name and picture, or null if there's no such channel. */
export async function channelInfo(env: TwitchEnv, login: string): Promise<StreamerResult["channel"] | null> {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) throw new TwitchError("Server is missing its Twitch credentials.");
  const [u] = await helix<HUser>(env, "users", [["login", login.toLowerCase()]]);
  return u ? { id: u.id, login: u.login, displayName: u.display_name, avatar: twitchAvatar(u.profile_image_url) } : null;
}

/**
 * The user says `login` is the channel of player `puuid` in this match
 * ("Played against a streamer it missed?"). Same timing check as above; the
 * user vouches for the channel, so only a stream of another game is refused.
 */
export async function checkChannel(env: TwitchEnv, match: MatchSummary, puuid: string, login: string): Promise<StreamerResult[]> {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) throw new TwitchError("Server is missing its Twitch credentials.");
  if (!match.players.some((p) => p.puuid === puuid)) return [];
  const matchStart = Date.parse(match.startedAt);
  const users = await helix<HUser>(env, "users", [["login", login.toLowerCase()]]);
  if (users.length === 0) throw new TwitchError(`There's no Twitch channel called ${login}.`);
  return checkChannels(env, match, new Map([[puuid, users[0]]]), matchStart, new Set([puuid]));
}
