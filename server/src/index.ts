// CrossPOV server (Cloudflare Worker).
//
// GET /api/health
// GET /api/version         newest app release, for the website
// GET /api/recent-matches?region=eu&name=<name>&tag=<tag>   last 10 match ids
// GET /api/latest-match?region=eu&name=<name>&tag=<tag>
// GET /api/match/<region>/<matchId>
// GET /api/match/<region>/<matchId>/streamers?me=<puuid>
//
// The HenrikDev API key lives only here, as the HENRIK_API_KEY secret.
// Responses are cached at Cloudflare's edge so each match is fetched from
// upstream once, which keeps us inside the free rate limit.

import { fromHenrikV4, isSkippedMatch, isSkippedMode, type HMatch, type MatchSummary } from "./match.ts";
import { parseLive, playerForStream, recordedVod, scannerLive, scannerRecFile, scannerWatch, scannerForgetLinks, scannerHealth, scannerLinks, scannerSaveLinks, scannerStreams, scannerVerify, type ScannerEnv, type ScannerStream, type VerifyResult } from "./scanner.ts";
import { clientVersion, LATEST_JSON, outdated, parseLatest, type Latest } from "./appVersion.ts";
import { channelInfo, checkChannel, findStreamers, isMainAccount, twitchAvatar, TwitchError, type StreamerResult, type TwitchEnv, type WrongGame } from "./twitch.ts";

/** A Workers Rate Limiting binding (wrangler.jsonc "ratelimits"). */
interface RateLimit {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}

export interface Env extends TwitchEnv, ScannerEnv {
  /** Requests per visitor IP, counted across Cloudflare's servers at each location. */
  API_LIMIT?: RateLimit;
  /** The same for requests that cost upstream quota or scanner time. */
  COSTLY_LIMIT?: RateLimit;
  HENRIK_API_KEY?: string;
  /** Optional override, used by tests. */
  HENRIK_BASE?: string;
  /** Optional override of the release feed, used by tests. */
  LATEST_JSON_URL?: string;
  ASSETS?: Fetcher;
}

const VERSION = "1";
const REGIONS = new Set(["na", "eu", "ap", "kr", "br", "latam"]);
const LATEST_TTL = 60; // seconds: a new match can appear at any time
const LATEST_LOOKBACK = 5; // matches asked for, to look past deathmatches and skirmishes
const MATCH_TTL = 60 * 60 * 24 * 7; // finished matches never change
const STREAMERS_TTL = 2 * 60; // VODs appear and grow, so re-check every couple of minutes

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(body: unknown, status = 200, maxAge = 0): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": maxAge > 0 ? `public, max-age=${maxAge}` : "no-store",
    },
  });
}

/** Riot names are 3-16 characters, tags 3-5; we allow a little slack but no path tricks. */
export function validRiotId(name: string, tag: string): boolean {
  // Tags can contain spaces ("X 3"), but not at either end.
  return /^[^/\\?#%]{1,32}$/u.test(name) && /^[\p{L}\p{N}](?:[\p{L}\p{N} ]{0,6}[\p{L}\p{N}])?$/u.test(tag);
}

const MATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * When HenrikDev says "too many requests", every request waits out the
 * cooldown here instead of piling on (which would only extend the limit).
 * Per server instance; apps back off on their own too.
 */
let henrikPausedUntil = 0;
const BUSY = "Match data is busy right now. CrossPOV will try again in a few minutes.";
const HENRIK_TROUBLE = "VALORANT match data (HenrikDev) is having trouble right now. CrossPOV will try again in a few minutes.";
const REGION_NAMES: Record<string, string> = { na: "North America", eu: "Europe", ap: "Asia Pacific", kr: "Korea", br: "Brazil", latam: "Latin America" };
const ACCOUNT_TTL = 60 * 60 * 24; // an account rarely changes region

export function resetHenrikPause(): void {
  henrikPausedUntil = 0;
}

async function henrik(env: Env, path: string): Promise<unknown> {
  if (!env.HENRIK_API_KEY) throw new HttpError(503, "Server is missing its HenrikDev API key.");
  if (Date.now() < henrikPausedUntil) throw new HttpError(429, BUSY);
  const base = env.HENRIK_BASE ?? "https://api.henrikdev.xyz";
  const res = await fetch(base + path, { headers: { Authorization: env.HENRIK_API_KEY, Accept: "application/json" } });
  if (res.ok) return res.json();
  if (res.status === 404) throw new HttpError(404, "No matches found for that Riot ID in that region.");
  if (res.status === 429) {
    const wait = Number(res.headers.get("retry-after")) || 30;
    henrikPausedUntil = Date.now() + Math.min(Math.max(wait, 5), 120) * 1000;
    throw new HttpError(429, BUSY);
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(503, "The server's HenrikDev API key was rejected.");
  throw new HttpError(502, HENRIK_TROUBLE);
}

/** Runs `load` once per cache key per TTL, using Cloudflare's edge cache. */
/** Loads already running in this server instance, so the same thing is never fetched twice at once. */
const inFlight = new Map<string, Promise<unknown>>();
/** How long a last-known answer may stand in when match data is busy. */
const STALE_TTL = 30 * 60;

/**
 * Edge-cached data. Concurrent requests for the same key share one load,
 * and if the load fails because match data is busy, the last answer from
 * the past half hour is served instead of an error.
 */
async function cachedData<T>(key: string, ttl: number, ctx: ExecutionContext | undefined, load: () => Promise<T>): Promise<T> {
  const cache = typeof caches !== "undefined" ? caches.default : undefined;
  const cacheKey = new Request(`https://cache.crosspov.internal/${VERSION}/${key}`);
  const staleKey = new Request(`https://cache.crosspov.internal/${VERSION}/stale/${key}`);
  const hit = cache ? await cache.match(cacheKey) : undefined;
  if (hit) return (await hit.json()) as T;
  const running = inFlight.get(key);
  if (running) return running as Promise<T>;
  const job = (async () => {
    try {
      const data = await load();
      if (cache) {
        const puts = Promise.all([
          cache.put(cacheKey, json(data, 200, ttl)),
          ttl < STALE_TTL ? cache.put(staleKey, json(data, 200, STALE_TTL)) : Promise.resolve(),
        ]);
        if (ctx) ctx.waitUntil(puts);
        else await puts;
      }
      return data;
    } catch (err) {
      if (err instanceof HttpError && err.status === 429 && cache) {
        const stale = await cache.match(staleKey);
        if (stale) return (await stale.json()) as T;
      }
      throw err;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, job);
  return job;
}

/** Recent match ids for a Riot ID (a light list; full matches load one by one via /api/match). */
async function recentMatches(url: URL, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const region = (url.searchParams.get("region") ?? "").toLowerCase();
  const name = (url.searchParams.get("name") ?? "").trim();
  const tag = (url.searchParams.get("tag") ?? "").trim().replace(/^#/, "");
  if (!REGIONS.has(region)) throw new HttpError(400, "Region must be one of: na, eu, ap, kr, br, latam.");
  if (!validRiotId(name, tag)) throw new HttpError(400, "Enter a Riot ID like Name#TAG.");
  const key = `recent/${region}/${encodeURIComponent(name.toLowerCase())}/${encodeURIComponent(tag.toLowerCase())}`;
  const body = await cachedData(key, LATEST_TTL, ctx, async () => {
    const path = `/valorant/v1/stored-matches/${region}/${encodeURIComponent(name)}/${encodeURIComponent(tag)}?size=10`;
    const res = (await henrik(env, path)) as { data?: { meta?: { id?: string; map?: { name?: string }; mode?: string; started_at?: string } }[] };
    const matches = (res.data ?? [])
      .map((d) => ({ id: d.meta?.id ?? "", map: d.meta?.map?.name ?? "", mode: d.meta?.mode ?? "", startedAt: d.meta?.started_at ?? "" }))
      .filter((m) => MATCH_ID.test(m.id));
    return { matches };
  });
  return json(body, 200, LATEST_TTL);
}

async function latestMatch(url: URL, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const region = (url.searchParams.get("region") ?? "").toLowerCase();
  const name = (url.searchParams.get("name") ?? "").trim();
  const tag = (url.searchParams.get("tag") ?? "").trim().replace(/^#/, "");
  if (!REGIONS.has(region)) throw new HttpError(400, "Region must be one of: na, eu, ap, kr, br, latam.");
  if (!validRiotId(name, tag)) throw new HttpError(400, "Enter a Riot ID like Name#TAG.");

  const latestIn = (r: string) =>
    cachedData(`latest/${r}/${encodeURIComponent(name.toLowerCase())}/${encodeURIComponent(tag.toLowerCase())}`, LATEST_TTL, ctx, async () => {
      // A few, so a deathmatch or skirmish played after a real match doesn't hide it.
      const path = `/valorant/v4/matches/${r}/pc/${encodeURIComponent(name)}/${encodeURIComponent(tag)}?size=${LATEST_LOOKBACK}`;
      const res = (await henrik(env, path)) as { data?: HMatch[] };
      const all = res.data ?? [];
      if (!all.length) throw new HttpError(404, "No recent matches found.");
      // Newest match that isn't a deathmatch or skirmish; if they all are, the newest (the app skips it).
      const pick = all.find((d) => !isSkippedMatch(d.metadata)) ?? all[0];
      const match: MatchSummary = fromHenrikV4(pick);
      return { match };
    });
  let body: { match: MatchSummary; accountRegion?: string };
  try {
    body = await latestIn(region);
  } catch (err) {
    // Asking the wrong region gets "not found", or from HenrikDev sometimes
    // an error. Ask which region the account is really on and try there.
    if (!(err instanceof HttpError) || (err.status !== 404 && err.status !== 502)) throw err;
    const real = await accountRegion(env, name, tag, ctx).catch(() => null);
    if (!real || real === region) {
      if (err.status === 404) throw new HttpError(404, `We couldn't find ${name}#${tag} in ${REGION_NAMES[region]}. Check your Riot ID and region in Settings.`);
      throw err;
    }
    body = { ...(await latestIn(real)), accountRegion: real };
  }
  // Start finding streamers and lining up their VODs now, in the background,
  // so the answer is ready (or nearly) when the app asks a moment later.
  if (ctx && body.match && !isSkippedMode(body.match.mode) && !isSkippedMode(body.match.map)) ctx.waitUntil(warmStreamers(body.accountRegion ?? region, body.match, env, ctx));
  return json(body, 200, LATEST_TTL);
}

const warmed = new Set<string>();

/** Looks the match's streamers up once, ahead of the app asking. Only for matches that just ended. */
async function warmStreamers(region: string, match: MatchSummary, env: Env, ctx: ExecutionContext): Promise<void> {
  const endedAgo = Date.now() - Date.parse(match.startedAt) - match.lengthMs;
  if (!(endedAgo < 30 * 60_000) || warmed.has(match.id)) return;
  warmed.add(match.id);
  if (warmed.size > 500) warmed.clear();
  try {
    // The app loads the full match next: keep the one we already have.
    await cachedData(`match/${match.id.toLowerCase()}`, MATCH_TTL, ctx, async () => match);
    await streamers(region, match.id, new URL("https://warm.local/"), env, ctx);
  } catch (err) {
    console.log(`warm-up for ${match.id} failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** The region a Riot account plays on ("na", "eu"...), from HenrikDev, cached for a day. */
async function accountRegion(env: Env, name: string, tag: string, ctx?: ExecutionContext): Promise<string | null> {
  return cachedData(`account/${encodeURIComponent(name.toLowerCase())}/${encodeURIComponent(tag.toLowerCase())}`, ACCOUNT_TTL, ctx, async () => {
    const res = (await henrik(env, `/valorant/v1/account/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`)) as { data?: { region?: string } };
    const r = res.data?.region?.toLowerCase();
    return r && REGIONS.has(r) ? r : null;
  });
}

async function loadMatch(region: string, id: string, env: Env, ctx?: ExecutionContext): Promise<MatchSummary> {
  if (!REGIONS.has(region)) throw new HttpError(400, "Unknown region.");
  if (!MATCH_ID.test(id)) throw new HttpError(400, "That isn't a match id.");
  return cachedData(`match/${id.toLowerCase()}`, MATCH_TTL, ctx, async () => {
    const res = (await henrik(env, `/valorant/v4/match/${region}/${id}`)) as { data?: HMatch };
    if (!res.data) throw new HttpError(404, "Match not found.");
    return fromHenrikV4(res.data);
  });
}

async function streamers(region: string, id: string, url: URL, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const me = url.searchParams.get("me") ?? undefined;
  if (me !== undefined && !/^[\w-]{1,100}$/.test(me)) throw new HttpError(400, "Bad player id.");
  const match = await loadMatch(region, id, env, ctx);
  // One Twitch check per match for everyone: the result covers all ten
  // players and is cached; each caller just has themselves filtered out.
  // Recent matches are re-checked every few minutes (VODs appear and grow);
  // older ones hardly change, so they're kept longer.
  const ageMs = Date.now() - Date.parse(match.startedAt) - match.lengthMs;
  const ttl = ageMs > 6 * 3_600_000 ? 6 * 3600 : STREAMERS_TTL;
  // "v2": answers cached before channels were checked for the game they streamed.
  const all = await cachedData(`streamers/v2/${id.toLowerCase()}`, ttl, ctx, async () => {
    try {
      // Channels saved earlier for these players (mains and smurfs) are checked first.
      // One saved only because of its name proves nothing more than the name,
      // so it has to show VALORANT like any other name match.
      const known = await scannerLinks(env, match.players.map((p) => p.puuid));
      const trusted = new Set([...known].filter(([, l]) => l.source !== "name").map(([puuid]) => puuid));
      const wrongGame: WrongGame[] = [];
      const found = await findStreamers(env, match, undefined, new Map([...known].map(([puuid, l]) => [puuid, l.login])), trusted, wrongGame);
      // Remember who streams on which account (checked: live with VALORANT under that name, or saved before).
      // A channel found by one word of a name is saved only once its VOD showed the match (below).
      const save = scannerSaveLinks(env, found.filter((s) => !s.byWord).map((s) => ({
        puuid: s.puuid,
        login: s.channel.login.toLowerCase(),
        userId: s.channel.id,
        kind: isMainAccount(s.name, s.channel.login) || known.get(s.puuid)?.kind === "main" ? "main" : "smurf",
        source: known.has(s.puuid) ? "saved" : "name",
      })));
      // A name-only link whose channel streamed another game while its player
      // was in this match belongs to someone else with that name: forget it.
      const wrong = wrongGame.filter((w) => w.verdict === "other" && known.get(w.puuid)?.source === "name" && known.get(w.puuid)?.login === w.login);
      const forget = scannerForgetLinks(env, wrong.map((w) => ({ puuid: w.puuid, login: w.login })));
      // Live under their name but saving no VODs: record them from now on.
      const watch = scannerWatch(env, found.filter((s) => !s.vod).map((s) => ({ login: s.channel.login.toLowerCase(), userId: s.channel.id })));
      const writes = Promise.all([save, forget, watch]);
      if (ctx) ctx.waitUntil(writes);
      else await writes;
      return { matchId: match.id, checkedAt: new Date().toISOString(), streamers: found };
    } catch (err) {
      if (err instanceof TwitchError) throw new HttpError(503, err.message);
      throw err;
    }
  });
  // Streamers the scoreboard scanner found (any name), not already found by name.
  // Its answer can take a few minutes ("pending"); apps check again later.
  const scan = await scannerStreams(env, match);
  const known = new Set(all.streamers.map((s) => s.channel.login.toLowerCase()));
  const foundPlayers = new Set(all.streamers.map((s) => s.puuid));
  // A find whose HUD showed which agent they played names the player: it's a
  // streamer like any found by name, with nobody asked to pick. The rest stay
  // suggestions (team known, player not).
  const named: (StreamerResult & { verify: VerifyResult })[] = [];
  const suggested: typeof scan.streams = [];
  for (const s of scan.streams) {
    if (known.has(s.login.toLowerCase())) continue;
    const puuid = s.noVod ? null : playerForStream(match, s);
    const hit = puuid && !foundPlayers.has(puuid) ? await scannerPick(env, match, puuid, s, url.origin, ttl, ctx) : null;
    if (!hit) {
      suggested.push(s);
      continue;
    }
    foundPlayers.add(hit.puuid);
    if (hit.puuid !== me) named.push({ ...hit, verify: { verdict: "match", delaySec: s.delaySec ?? null } });
  }
  // Each streamer's VOD runs late by agent select plus their stream delay
  // (1-2 minutes): the scanner measures it from when rounds ended, so clips
  // are cut at the right second. "pending" until it has (a minute or two).
  const shown = all.streamers.filter((s) => s.puuid !== me);
  // Teammates never fight you, so there's nothing of theirs to clip: don't
  // have the scanner line up their VOD.
  const myTeam = me ? match.players.find((p) => p.puuid === me)?.team : undefined;
  const measured = (
    await Promise.all(
      shown.map(async (s) => {
        const team = match.players.find((p) => p.puuid === s.puuid)?.team;
        // Found by one word of a name: their VOD must show this match from that player's side.
        if (s.byWord && team) {
          const verify = await scannerVerify(env, match, s.channel.login, team, "check");
          if (verify.verdict === "different" || verify.verdict === "otherTeam") return null;
          if (verify.verdict === "match" && ctx) {
            ctx.waitUntil(scannerSaveLinks(env, [{ puuid: s.puuid, login: s.channel.login.toLowerCase(), userId: s.channel.id, kind: "main", source: "scoreboard" }]));
          }
          return { ...s, verify };
        }
        if (!s.vod || !team || (myTeam && team === myTeam)) return s;
        // Every channel found by name or a saved link is checked against its
        // VOD's scoreboard before it's clipped: a saved link can be wrong (a
        // channel streaming someone else's match was once tied to this player),
        // and being live with VALORANT doesn't mean this match.
        const verify = await scannerVerify(env, match, s.channel.login, team, "check");
        if (verify.verdict === "different" || verify.verdict === "otherTeam") {
          // Their VOD showed other scores: not this player's channel, so stop linking them.
          const forget = scannerForgetLinks(env, [{ puuid: s.puuid, login: s.channel.login.toLowerCase(), proven: true }]);
          if (ctx) ctx.waitUntil(forget);
          else await forget;
          return null;
        }
        return { ...s, verify };
      }),
    )
  ).filter((s) => s !== null);
  measured.push(...named);
  const pending = scan.status === "pending" || measured.some((s) => "verify" in s && s.verify?.verdict === "pending");
  return json({ ...all, streamers: measured, suggested, scanner: scan.status }, 200, pending ? 0 : ttl);
}

/**
 * The scanner saw `login` in this match as player `puuid` (by their agent):
 * their channel and VOD as for a name match, cached like it. The link is
 * saved, so their later matches are found by account at once. Null if
 * Twitch doesn't show them live or with a VOD for it.
 */
async function scannerPick(env: Env, match: MatchSummary, puuid: string, s: ScannerStream, origin: string, ttl: number, ctx?: ExecutionContext): Promise<StreamerResult | null> {
  const login = s.login;
  return cachedData(`scanpick/${match.id.toLowerCase()}/${login.toLowerCase()}`, ttl, ctx, async () => {
    const player = match.players.find((p) => p.puuid === puuid);
    if (!player) return null;
    let hit: StreamerResult | undefined;
    try {
      const recorded = recordedVod(origin, s);
      if (recorded) {
        // No Twitch VOD: our recording of their stream stands in for it.
        const channel = await channelInfo(env, login);
        hit = channel ? { puuid, name: player.name, tag: player.tag, channel, vod: recorded, liveGame: null } : undefined;
      } else {
        [hit] = await checkChannel(env, match, puuid, login.toLowerCase());
      }
    } catch (err) {
      if (err instanceof TwitchError) return null;
      throw err;
    }
    if (!hit) return null;
    const save = scannerSaveLinks(env, [{
      puuid,
      login: hit.channel.login.toLowerCase(),
      userId: hit.channel.id,
      kind: isMainAccount(player.name, hit.channel.login) ? "main" : "smurf",
      source: "scoreboard",
    }]);
    if (ctx) ctx.waitUntil(save);
    else await save;
    return hit;
  });
}

async function channel(region: string, id: string, url: URL, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const login = (url.searchParams.get("login") ?? "").trim().toLowerCase();
  const puuid = url.searchParams.get("puuid") ?? "";
  if (!/^[a-z0-9_]{3,25}$/.test(login)) throw new HttpError(400, "That isn't a Twitch channel name.");
  if (!/^[\w-]{1,100}$/.test(puuid)) throw new HttpError(400, "Bad player id.");
  const match = await loadMatch(region, id, env, ctx);
  try {
    let found = await checkChannel(env, match, puuid, login);
    const team = match.players.find((p) => p.puuid === puuid)?.team;
    const player = match.players.find((p) => p.puuid === puuid);
    // No Twitch VOD: our recording of their stream, if the VPS made one for this match.
    const recorded = found[0]?.vod ? undefined : (await scannerStreams(env, match)).streams.find((s) => s.login.toLowerCase() === login && s.recording);
    const recVod = recorded ? recordedVod(url.origin, recorded) : null;
    if (recorded && recVod && team && player) {
      const channel = found[0]?.channel ?? (await channelInfo(env, login));
      if (channel) {
        found = [{ puuid, name: player.name, tag: player.tag, channel, vod: recVod, liveGame: found[0]?.liveGame ?? null }];
        // The recording already showed this match's scoreboard, from the streamer's team.
        const verify: VerifyResult = recorded.team === team ? { verdict: "match", delaySec: recorded.delaySec ?? null } : { verdict: "otherTeam" };
        if (verify.verdict === "match") {
          const save = scannerSaveLinks(env, [{ puuid, login, userId: channel.id, kind: isMainAccount(player.name, login) ? "main" : "smurf", source: "submitted" }]);
          if (ctx) ctx.waitUntil(save);
          else await save;
        }
        return json({ matchId: match.id, checkedAt: new Date().toISOString(), streamers: found, verify });
      }
    }
    if (found[0] && !found[0].vod) {
      // Live without saving VODs: record them from now on, for the next match against them.
      const watch = scannerWatch(env, [{ login, userId: found[0].channel.id }]);
      if (ctx) ctx.waitUntil(watch);
      else await watch;
    }
    // They were live; the scanner checks their VOD really shows this match
    // (a channel linked to the wrong player, or someone else's stream, would
    // otherwise give clips of a different game). Takes a minute: "pending".
    const verify = found.length && team ? await scannerVerify(env, match, login, team) : { verdict: "unknown" as const };
    // Their VOD showed this match: remember this account is theirs (a smurf unless the name matches).
    if (verify.verdict === "match" && found[0] && player) {
      const save = scannerSaveLinks(env, [{
        puuid,
        login: found[0].channel.login.toLowerCase(),
        userId: found[0].channel.id,
        kind: isMainAccount(player.name, found[0].channel.login) ? "main" : "smurf",
        source: "submitted",
      }]);
      if (ctx) ctx.waitUntil(save);
      else await save;
    }
    return json({ matchId: match.id, checkedAt: new Date().toISOString(), streamers: found, verify });
  } catch (err) {
    if (err instanceof TwitchError) throw new HttpError(err.message.startsWith("There's no") ? 404 : 503, err.message);
    throw err;
  }
}

// Best-effort limit per visitor IP (per server instance): keeps a public
// demo from using up the HenrikDev and Twitch quotas. Health is exempt.
// Generous: an app lining up several streamers asks every 10 s; answers are cached.
const LIMIT_PER_MINUTE = 60;
const hits = new Map<string, number[]>();

/** Requests that spend HenrikDev quota on new names, or queue scanner work. */
export function costly(pathname: string): boolean {
  return pathname === "/api/latest-match" || pathname === "/api/recent-matches" || /^\/api\/match\/[^/]+\/[^/]+\/channel$/.test(pathname);
}

/**
 * Over the limit? The in-memory count is per server instance (easily spread
 * across many); Cloudflare's rate limiters count across a whole location.
 * A limiter that fails lets the request through.
 */
async function overLimit(env: Env, ip: string, pathname: string): Promise<boolean> {
  if (rateLimited(ip)) return true;
  const over = async (l: RateLimit | undefined) => {
    try {
      return l ? !(await l.limit({ key: ip })).success : false;
    } catch {
      return false;
    }
  };
  return (await over(env.API_LIMIT)) || (costly(pathname) && (await over(env.COSTLY_LIMIT)));
}

/** The scanner's health, asked at most every 30 s per instance (health isn't rate limited). */
let scannerHealthCache: { at: number; value: unknown } | null = null;
async function cachedScannerHealth(env: Env): Promise<unknown> {
  if (scannerHealthCache && Date.now() - scannerHealthCache.at < 30_000) return scannerHealthCache.value;
  const value = await scannerHealth(env);
  scannerHealthCache = { at: Date.now(), value };
  return value;
}

export function rateLimited(ip: string, now = Date.now()): boolean {
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear(); // never grow without bound
  return recent.length > LIMIT_PER_MINUTE;
}

const LATEST_TTL_S = 10 * 60;

/** The newest app release, cached for a few minutes. Null if GitHub can't be reached. */
async function latestRelease(env: Env, ctx?: ExecutionContext): Promise<Latest | null> {
  try {
    return await cachedData("latest-release", LATEST_TTL_S, ctx, async () => {
      const res = await fetch(env.LATEST_JSON_URL ?? LATEST_JSON, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`release feed ${res.status}`);
      const latest = parseLatest(await res.json());
      if (!latest) throw new Error("release feed unreadable");
      return latest;
    });
  } catch {
    return null; // Never lock people out because GitHub is down.
  }
}

/**
 * A streamer's Twitch profile picture, passed through this server so the app
 * and the website never contact Twitch directly. Only pictures from Twitch's
 * image server; Cloudflare keeps each for a week.
 */
async function avatar(url: URL): Promise<Response> {
  const src = twitchAvatar(url.searchParams.get("u") ?? undefined);
  if (!src) return new Response(null, { status: 400 });
  const res = await fetch(src, { cf: { cacheTtl: 7 * 24 * 3600, cacheEverything: true } } as RequestInit);
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !/^image\/(png|jpeg|webp|gif)$/.test(type)) return new Response(null, { status: 404 });
  return new Response(res.body, {
    headers: { "content-type": type, "cache-control": "public, max-age=604800", "x-content-type-options": "nosniff", "access-control-allow-origin": "*" },
  });
}

export async function handleApi(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  // Streamers' pictures load many at once and are cached: not rate limited.
  if (url.pathname === "/api/avatar") return avatar(url);
  // A match's recording of a streamer who saves no VODs (the app cuts clips from it).
  const rec = /^\/api\/rec\/([0-9a-f]{32})\/([\w.]+)$/.exec(url.pathname);
  if (rec) return (await scannerRecFile(env, rec[1], rec[2])) ?? json({ error: "Not found." }, 404);
  const ip = request.headers.get("cf-connecting-ip");
  if (ip && url.pathname !== "/api/health" && (await overLimit(env, ip, url.pathname))) {
    return json({ error: "Too many requests. Wait a minute and try again." }, 429);
  }
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-max-age": "86400" },
    });
  }
  if (request.method !== "GET") return json({ error: "Only GET is supported." }, 405);
  const client = clientVersion(request.headers.get("user-agent"));
  if (client && url.pathname !== "/api/health") {
    const message = outdated(client, await latestRelease(env, ctx));
    if (message) return json({ error: message, updateRequired: true }, 426);
  }
  try {
    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        version: VERSION,
        matchData: Boolean(env.HENRIK_API_KEY),
        twitch: Boolean(env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET),
        scanner: await cachedScannerHealth(env),
      });
    }
    if (url.pathname === "/api/version") {
      // For the website's download button: the newest release, from the update feed.
      const latest = await latestRelease(env, ctx);
      if (!latest) return json({ error: "Release info isn't available right now." }, 503);
      return json({ version: latest.version, releasedAt: new Date(latest.publishedMs).toISOString() }, 200, 300);
    }
    if (url.pathname === "/api/live") {
      // The score of a match being played now: streams showing it get recorded.
      const live = parseLive(url.searchParams.get("start"), url.searchParams.get("d"));
      if (!live) return json({ error: "Bad live score." }, 400);
      return json({ status: await scannerLive(env, live) });
    }
    if (url.pathname === "/api/latest-match") return await latestMatch(url, env, ctx);
    if (url.pathname === "/api/recent-matches") return await recentMatches(url, env, ctx);
    const c = url.pathname.match(/^\/api\/match\/([a-z]+)\/([^/]+)\/channel$/);
    if (c) return await channel(c[1], c[2], url, env, ctx);
    const s = url.pathname.match(/^\/api\/match\/([a-z]+)\/([^/]+)\/streamers$/);
    if (s) return await streamers(s[1], s[2], url, env, ctx);
    const m = url.pathname.match(/^\/api\/match\/([a-z]+)\/([^/]+)$/);
    if (m) return json({ match: await loadMatch(m[1], m[2], env, ctx) }, 200, MATCH_TTL);
    return json({ error: "Not found." }, 404);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    console.error("unhandled", err);
    return json({ error: "Something went wrong on the server." }, 500);
  }
}

const RELEASES = "https://github.com/SaeedBataineh/CrossPOV/releases/latest";
/** Where release files live; only files from here are ever handed out. */
const RELEASE_FILES = "https://github.com/SaeedBataineh/CrossPOV/releases/";

/** A release's files: https://github.com/.../releases/download/<tag>/<name>. */
const RELEASE_DOWNLOAD = `${RELEASE_FILES}download/`;
/** Files crosspov.com hands out by path: a version's files, or the tools. Neither ever changes once published. */
// Release files: .exe, and .zip among the tools (the slim OBS).
const FILE_PATH = /^\/files\/(v\d+\.\d+\.\d+|tools)\/([\w.-]+\.(?:exe|zip))$/;
const FILE_TTL = 365 * 24 * 3600;
const UPDATE_TTL = 120;

/**
 * Short, permanent download links for the website, and the app's updates:
 *   /download            -> the newest single CrossPOV.exe
 *   /download/installer  -> the newest installer (its file name has the version in it)
 *   /files/<tag>/<name>  -> a release file (updates, tools), kept at Cloudflare near each user
 *   /update/latest.json  -> the update feed, pointing at /files/ instead of GitHub
 */
export async function downloadRedirect(pathname: string, env: Env, ctx?: ExecutionContext, range?: string | null): Promise<Response | null> {
  const path = pathname.replace(/\/+$/, "");
  if (path === "/update/latest.json") return updateFeed(env, ctx);
  const f = FILE_PATH.exec(path);
  if (f && (f[1] === "tools" || !f[2].endsWith(".zip"))) return serveFile(`${RELEASE_DOWNLOAD}${f[1]}/${f[2]}`, f[2], ctx, range);
  if (path === "/download") {
    // The newest version's own file never changes, so Cloudflare can keep it.
    const latest = await latestRelease(env, ctx);
    if (latest) {
      const res = await serveFile(`${RELEASE_DOWNLOAD}v${latest.version}/CrossPOV.exe`, "CrossPOV.exe", ctx, range);
      if (res.ok) return res;
    }
    return serveFile(`${RELEASES}/download/CrossPOV.exe`, "CrossPOV.exe", ctx, range);
  }
  if (path !== "/download/installer") return null;
  try {
    const url = await cachedData("installer-url", LATEST_TTL_S, ctx, async () => {
      const res = await fetch(env.LATEST_JSON_URL ?? LATEST_JSON, { headers: { accept: "application/json" } });
      const body = (await res.json()) as { platforms?: Record<string, { url?: string }> };
      const u = body.platforms?.["windows-x86_64"]?.url;
      if (!u || !u.startsWith(RELEASE_DOWNLOAD)) throw new Error("no installer");
      return u;
    });
    return serveFile(url, decodeURIComponent(url.split("/").pop() ?? "CrossPOV-setup.exe"), ctx, range);
  } catch {
    return unavailable();
  }
}

/**
 * The update feed with its file links moved to crosspov.com/files/. The
 * signatures inside are untouched: the app still only installs files signed
 * by us, wherever they came from. Fails (so apps fall back to GitHub) rather
 * than serve something half-right.
 */
async function updateFeed(env: Env, ctx?: ExecutionContext): Promise<Response> {
  try {
    const body = await cachedData("update-feed", UPDATE_TTL, ctx, async () => {
      const res = await fetch(env.LATEST_JSON_URL ?? LATEST_JSON, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`release feed ${res.status}`);
      const feed = rewriteFeed(await res.json());
      if (!feed) throw new Error("release feed unreadable");
      return feed;
    });
    return json(body, 200, UPDATE_TTL);
  } catch {
    return unavailable();
  }
}

/** Points each platform's file at crosspov.com/files/; null if any link isn't one of our release files. */
export function rewriteFeed(feed: unknown): unknown {
  const f = feed as { version?: unknown; platforms?: Record<string, { url?: unknown; signature?: unknown }> };
  if (!parseLatest(f) || !f.platforms || typeof f.platforms !== "object") return null;
  const platforms: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(f.platforms)) {
    const url = typeof p?.url === "string" ? p.url : "";
    const rest = url.startsWith(RELEASE_DOWNLOAD) ? url.slice(RELEASE_DOWNLOAD.length) : "";
    if (!FILE_PATH.test(`/files/${rest}`) || typeof p.signature !== "string") return null;
    platforms[name] = { ...p, url: `https://crosspov.com/files/${rest}` };
  }
  return { ...f, platforms };
}

/**
 * Hands out a release file from crosspov.com itself, so the download link
 * (and the browser's downloads list) shows crosspov.com rather than where
 * the file is hosted. A version's files never change, so Cloudflare keeps
 * them for a year near each user, and resumes broken downloads (Range).
 * "latest" links change with each release and are never kept.
 */
async function serveFile(url: string, filename: string, ctx?: ExecutionContext, range?: string | null): Promise<Response> {
  if (!url.startsWith(RELEASE_FILES) || !/^[\w.-]+\.(?:exe|zip)$/.test(filename)) return unavailable();
  const fixed = url.startsWith(RELEASE_DOWNLOAD);
  const cache = fixed && typeof caches !== "undefined" ? caches.default : undefined;
  const key = `https://cache.crosspov.internal/files/${url.slice(RELEASE_DOWNLOAD.length)}`;
  try {
    let res = cache ? await cache.match(new Request(key, { headers: range ? { range } : {} })) : undefined;
    if (!res) {
      // No cf cache options here: GitHub answers with a redirect to a link
      // that expires, which must never be kept.
      const got = await fetch(url, { redirect: "follow" });
      if (!got.ok || !got.body) return unavailable();
      res = got;
      if (cache && ctx) {
        const [mine, keep] = got.body.tee();
        const stored = new Headers({ "content-type": "application/octet-stream", "cache-control": `public, max-age=${FILE_TTL}` });
        const length = got.headers.get("content-length");
        if (length) stored.set("content-length", length);
        ctx.waitUntil(cache.put(key, new Response(keep, { status: 200, headers: stored })).catch(() => {}));
        res = new Response(mine, got);
      }
    }
    const headers = new Headers({
      "content-type": filename.endsWith(".zip") ? "application/zip" : "application/vnd.microsoft.portable-executable",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": fixed ? "public, max-age=86400" : "public, max-age=300",
      "x-content-type-options": "nosniff",
    });
    for (const h of ["content-length", "content-range"]) {
      const v = res.headers.get(h);
      if (v) headers.set(h, v);
    }
    if (fixed) headers.set("accept-ranges", "bytes");
    return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers });
  } catch {
    return unavailable();
  }
}

function unavailable(): Response {
  return new Response("The download isn't available right now. Please try again in a minute.", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "60" },
  });
}

/** Browser protections for the website: only our own code runs, nobody can frame it. */
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://media.valorant-api.com; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

export function withSecurityHeaders(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

/** The policy with one page view's nonce allowed for inline scripts. */
export function cspWithNonce(nonce: string): string {
  return SECURITY_HEADERS["content-security-policy"].replace("script-src 'self'", `script-src 'self' 'nonce-${nonce}'`);
}

/**
 * Website pages: the security headers, and for HTML a fresh nonce on every
 * inline <script> (the Next.js site needs a few to start up) so the policy
 * still blocks any inline script it didn't send. Other files pass through.
 */
export function secureSitePage(res: Response): Response {
  const out = withSecurityHeaders(res);
  if (!(out.headers.get("content-type") ?? "").includes("text/html") || typeof HTMLRewriter === "undefined") return out;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  out.headers.set("content-security-policy", cspWithNonce(nonce));
  // The page differs per view now, so it must not be stored in shared caches as-is.
  out.headers.set("cache-control", "no-cache");
  return new HTMLRewriter()
    .on("script", {
      element(el) {
        if (!el.hasAttribute("src")) el.setAttribute("nonce", nonce);
      },
    })
    .transform(out);
}

/**
 * The website's build files (/_next/static/...) have a fingerprint of their
 * content in their names, so a name never shows different content: browsers
 * may keep them for a year instead of re-checking each on every visit.
 */
export function cacheBuildFiles(pathname: string, res: Response): Response {
  if (!pathname.startsWith("/_next/static/") || res.status !== 200) return res;
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "public, max-age=31536000, immutable");
  return out;
}

/** "https://crosspov.com//riot.txt" -> "https://crosspov.com/riot.txt"; null if nothing to change. */
export function collapseSlashes(url: URL): string | null {
  const path = url.pathname.replace(/\/{2,}/g, "/");
  if (path === url.pathname) return null;
  const to = new URL(url.toString());
  to.pathname = path;
  return to.toString();
}

/** www.crosspov.com/anything -> crosspov.com/anything */
export function wwwRedirect(url: URL): string | null {
  if (!url.hostname.startsWith("www.")) return null;
  const to = new URL(url.toString());
  to.hostname = url.hostname.slice(4);
  return to.toString();
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const www = wwwRedirect(url);
    if (www) return Response.redirect(www, 301);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env, ctx);
    const dl = await downloadRedirect(url.pathname, env, ctx, request.headers.get("range"));
    if (dl) return dl;
    // Everything else is the website (the app's UI is the demo at /demo). "//riot.txt" (as Riot's verifier asks for) serves "/riot.txt".
    if (env.ASSETS) {
      const clean = collapseSlashes(url);
      return cacheBuildFiles(url.pathname, secureSitePage(await env.ASSETS.fetch(clean ? new Request(clean, request) : request)));
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
