import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  findStreamers,
  gamesBetween,
  gameVerdict,
  isMainAccount,
  loginCandidates,
  wordCandidates,
  parseTwitchDuration,
  resetTwitchToken,
  twitchAvatar,
  vodCovers,
  type WrongGame,
} from "../src/twitch.ts";
import type { MatchSummary } from "../src/match.ts";

const START = "2026-11-24T19:00:00.000Z";
const startMs = Date.parse(START);

const MATCH: MatchSummary = {
  id: "0b6d5e1f-1a2b-4c3d-8e9f-0123456789ab",
  map: "Ascent",
  mode: "Competitive",
  region: "eu",
  startedAt: START,
  lengthMs: 30 * 60_000,
  teams: [],
  rounds: [],
  kills: [],
  players: [
    { puuid: "me", name: "Me Myself", tag: "EUW", team: "Blue", agent: "Jett", kills: 0, deaths: 0, assists: 0 },
    { puuid: "p1", name: "TTV Salt_Boran", tag: "sad", team: "Red", agent: "Omen", kills: 0, deaths: 0, assists: 0 },
    { puuid: "p2", name: "random guy", tag: "123", team: "Red", agent: "Sage", kills: 0, deaths: 0, assists: 0 },
    { puuid: "p3", name: "livenovod", tag: "1", team: "Red", agent: "Neon", kills: 0, deaths: 0, assists: 0 },
    { puuid: "p4", name: "ab", tag: "1", team: "Red", agent: "Neon", kills: 0, deaths: 0, assists: 0 },
  ],
};

const ENV = {
  TWITCH_CLIENT_ID: "cid",
  TWITCH_CLIENT_SECRET: "secret",
  TWITCH_API_BASE: "https://api.test",
  TWITCH_AUTH_BASE: "https://id.test",
  TWITCH_GQL_BASE: "https://gql.test",
};

type Chapter = [startSec: number, durationSec: number, game: string];
/** Twitch GraphQL's answer about these VODs: a game, or chapters when they switched games. */
async function gqlReply(req: RequestInit | undefined, vods: Record<string, string | null | Chapter[]>): Promise<Response> {
  const query = String(JSON.parse(String(req?.body)).query);
  const data: Record<string, unknown> = {};
  for (const [, alias, id] of query.matchAll(/(v\d+): video\(id: "([^"]+)"\)/g)) {
    const v = vods[id];
    if (v === undefined) data[alias] = null;
    else if (Array.isArray(v))
      data[alias] = {
        game: { name: v[v.length - 1][2] },
        moments: { edges: v.map(([s, d, g]) => ({ node: { positionMilliseconds: s * 1000, durationMilliseconds: d * 1000, details: { game: { name: g } } } })) },
      };
    else data[alias] = { game: v === null ? null : { name: v }, moments: { edges: [] } };
  }
  return Response.json({ data });
}

beforeEach(() => resetTwitchToken());

test("turns Riot names into likely Twitch logins", () => {
  assert.deepEqual(loginCandidates("TTV Salt_Boran"), ["ttvsalt_boran", "salt_boran", "saltboran"]);
  assert.deepEqual(loginCandidates("Sir Doohickey"), ["sirdoohickey"]);
  assert.deepEqual(loginCandidates("Brütüs"), ["brutus"]);
  assert.deepEqual(loginCandidates("ab"), [], "too short for a Twitch login");
});

test("single words of a multi-word name are weaker guesses", () => {
  assert.deepEqual(wordCandidates("SEN TenZx"), ["tenzx"]);
  assert.deepEqual(wordCandidates("100T Asuna_"), ["asuna_"]);
  assert.deepEqual(wordCandidates("TTV Salt_Boran"), [], "already a whole-name guess");
  assert.deepEqual(wordCandidates("Sir Doohickey"), ["doohickey"]);
  assert.deepEqual(wordCandidates("Shroud"), [], "one word: the whole name covers it");
  assert.deepEqual(wordCandidates("the big boss"), [], "short words are too common");
});

test("parses Twitch durations", () => {
  assert.equal(parseTwitchDuration("3h2m1s"), 10921);
  assert.equal(parseTwitchDuration("45m"), 2700);
  assert.equal(parseTwitchDuration("12s"), 12);
  assert.equal(parseTwitchDuration("bad"), 0);
});

test("a VOD counts only if it was recording when the match started", () => {
  assert.ok(vodCovers({ startMs: startMs - 3_600_000, durationSec: 7200 }, startMs));
  assert.ok(vodCovers({ startMs: startMs + 30_000, durationSec: 7200 }, startMs), "a minute of slack");
  assert.ok(!vodCovers({ startMs: startMs + 5 * 60_000, durationSec: 7200 }, startMs), "started after the match");
  assert.ok(!vodCovers({ startMs: startMs - 7_200_000, durationSec: 3600 }, startMs), "ended before the match");
});

test("finds players who were streaming during the match", async () => {
  const seen: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(url.pathname + url.search);
    const reply = (data: unknown) => Response.json({ data });
    if (url.host === "id.test") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.host === "gql.test") return gqlReply(init, { v1: "VALORANT" });
    if (url.pathname === "/helix/users") {
      const logins = url.searchParams.getAll("login");
      assert.ok(!logins.includes("memyself"), "the requester is never looked up");
      return reply(
        [
          { id: "1", login: "salt_boran", display_name: "Salt_Boran" },
          { id: "2", login: "randomguy", display_name: "randomguy" },
          { id: "3", login: "livenovod", display_name: "LiveNoVod" },
        ].filter((u) => logins.includes(u.login)),
      );
    }
    if (url.pathname === "/helix/streams") {
      return reply([
        { id: "s1", user_id: "1", game_name: "VALORANT", started_at: new Date(startMs - 3_600_000).toISOString() },
        { id: "s3", user_id: "3", game_name: "VALORANT", started_at: new Date(startMs - 600_000).toISOString() },
      ]);
    }
    if (url.pathname === "/helix/videos") {
      const user = url.searchParams.get("user_id");
      if (user === "1")
        return reply([{ id: "v1", url: "https://www.twitch.tv/videos/v1", created_at: new Date(startMs - 3_600_000).toISOString(), duration: "1h45m", type: "archive", stream_id: "s1" }]);
      if (user === "2")
        // Same-named account, but streamed yesterday: not our match.
        return reply([{ id: "v2", url: "u", created_at: new Date(startMs - 86_400_000).toISOString(), duration: "2h", type: "archive", stream_id: "x" }]);
      return reply([]);
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    const found = await findStreamers(ENV, MATCH, "me");
    assert.equal(found.length, 2, JSON.stringify(found));
    const salt = found.find((f) => f.puuid === "p1")!;
    assert.equal(salt.channel.login, "salt_boran", "the TTV prefix is stripped");
    assert.deepEqual(salt.vod, {
      id: "v1",
      url: "https://www.twitch.tv/videos/v1",
      startedAt: new Date(startMs - 3_600_000).toISOString(),
      durationSec: 6300,
      offsetSec: 3600,
      live: true,
    });
    assert.equal(salt.liveGame, "VALORANT");
    const noVod = found.find((f) => f.puuid === "p3")!;
    assert.equal(noVod.vod, null, "live during the match but VODs are off");
    assert.ok(!found.some((f) => f.puuid === "p2"), "same name, wrong time: ignored");
    assert.equal(seen.filter((s) => s.startsWith("/helix/users")).length, 1, "one users call for the whole lobby");
    assert.equal(seen.filter((s) => s.startsWith("/gql")).length, 1, "one game lookup for every VOD");
  } finally {
    globalThis.fetch = real;
  }
});

test("explains missing credentials", async () => {
  await assert.rejects(findStreamers({}, MATCH), /missing its Twitch credentials/);
});

test("checks a channel the user names for a player", async () => {
  const { checkChannel } = await import("../src/twitch.ts");
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const reply = (data: unknown) => Response.json({ data });
    if (url.host === "id.test") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.pathname === "/helix/users") return reply(url.searchParams.get("login") === "hiddenname" ? [{ id: "7", login: "hiddenname", display_name: "HiddenName" }] : []);
    if (url.pathname === "/helix/streams") return reply([]);
    if (url.pathname === "/helix/videos")
      return reply([{ id: "v7", url: "https://www.twitch.tv/videos/v7", created_at: new Date(startMs - 600_000).toISOString(), duration: "3h", type: "archive", stream_id: "s7" }]);
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    const found = await checkChannel(ENV, MATCH, "p2", "HiddenName");
    assert.equal(found.length, 1);
    assert.equal(found[0].puuid, "p2", "linked to the player the user picked");
    assert.equal(found[0].vod?.offsetSec, 600);
    assert.equal(found[0].vod?.live, false);
    await assert.rejects(checkChannel(ENV, MATCH, "p2", "nobodyhere"), /no Twitch channel/);
    assert.deepEqual(await checkChannel(ENV, MATCH, "not-in-match", "hiddenname"), []);
  } finally {
    globalThis.fetch = real;
  }
});

test("a smurf saved before is found though its name matches nothing", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const reply = (data: unknown) => Response.json({ data });
    if (url.host === "id.test") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.pathname === "/helix/users") {
      const logins = url.searchParams.getAll("login");
      return reply([{ id: "9", login: "nature", display_name: "NaturE" }].filter((u) => logins.includes(u.login)));
    }
    if (url.pathname === "/helix/streams") return reply([]);
    if (url.pathname === "/helix/videos") {
      if (url.searchParams.get("user_id") === "9")
        return reply([{ id: "v9", url: "https://www.twitch.tv/videos/v9", created_at: new Date(startMs - 3_600_000).toISOString(), duration: "3h", type: "archive", stream_id: "z" }]);
      return reply([]);
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    // "random guy" (p2) is NaturE's smurf, saved earlier.
    // Its VOD showed the match before (scoreboard), so a game Twitch won't
    // tell us (here: no answer at all) doesn't count against it.
    const found = await findStreamers(ENV, MATCH, "me", new Map([["p2", "nature"]]), new Set(["p2"]));
    assert.deepEqual(found.map((f) => [f.puuid, f.channel.login]), [["p2", "nature"]]);
    assert.equal(found[0].vod?.offsetSec, 3600);
    // Saved only because of a name, it has to show VALORANT like any name match.
    assert.deepEqual(await findStreamers(ENV, MATCH, "me", new Map([["p2", "nature"]])), []);
  } finally {
    globalThis.fetch = real;
  }
});

test("a main account is one whose name is the channel", () => {
  assert.ok(isMainAccount("TTV Salt_Boran", "salt_boran"));
  assert.ok(isMainAccount("NaturE", "nature"));
  assert.ok(!isMainAccount("random guy", "nature"), "a smurf");
});

test("twitchAvatar keeps only Twitch profile pictures, at a small size", () => {
  assert.equal(
    twitchAvatar("https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-300x300.png"),
    "https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-70x70.png",
  );
  assert.equal(twitchAvatar("https://example.com/jtv_user_pictures/a-300x300.png"), undefined);
  assert.equal(twitchAvatar("http://static-cdn.jtvnw.net/jtv_user_pictures/a-300x300.png"), undefined);
  assert.equal(twitchAvatar(undefined), undefined);
});

test("works out which games were on a VOD during the match", () => {
  assert.deepEqual(gamesBetween({ game: "VALORANT", chapters: [] }, 600, 2400), ["VALORANT"]);
  const switched = {
    game: "Just Chatting",
    chapters: [
      { startSec: 0, durationSec: 1800, game: "Deadlock" },
      { startSec: 1800, durationSec: 3600, game: "VALORANT" },
      { startSec: 5400, durationSec: 0, game: "Just Chatting" },
    ],
  };
  assert.deepEqual(gamesBetween(switched, 600, 1500), ["Deadlock"]);
  assert.deepEqual(gamesBetween(switched, 1700, 3500), ["Deadlock", "VALORANT"]);
  assert.deepEqual(gamesBetween(switched, 6000, 7000), ["Just Chatting"], "the chapter still running");
  assert.equal(gameVerdict(["VALORANT"]), "valorant");
  assert.equal(gameVerdict(["Deadlock", "Valorant"]), "valorant", "switched to VALORANT during the match");
  assert.equal(gameVerdict(["Deadlock"]), "other");
  assert.equal(gameVerdict([null, ""]), "unknown");
  assert.equal(gameVerdict([]), "unknown");
});

/**
 * A lobby where several players share a name with a Twitch channel. Each
 * channel is live from before the match; what it streamed differs.
 */
function lobbyFetch(opts: { gql: "ok" | "down"; channelGame?: string; seen?: string[] }) {
  const players = ["deku", "tenzlike", "switcher", "chatter", "offline"];
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    opts.seen?.push(url.host + url.pathname);
    const reply = (data: unknown) => Response.json({ data });
    if (url.host === "id.test") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.host === "gql.test") {
      if (opts.gql === "down") return new Response("nope", { status: 500 });
      return gqlReply(init, {
        "100": "Deadlock", // deku: a Deadlock streamer who happens to be called deku
        "200": "VALORANT", // a real VALORANT streamer named like the player
        "300": [[0, 1800, "Deadlock"], [1800, 0, "VALORANT"]], // switched to VALORANT before the match
        "400": [[0, 3000, "VALORANT"], [3000, 0, "Just Chatting"]], // VALORANT earlier, Just Chatting during the match
      });
    }
    if (url.pathname === "/helix/users") {
      const logins = url.searchParams.getAll("login");
      return reply(players.map((login, i) => ({ id: String(i + 1), login, display_name: login })).filter((u) => logins.includes(u.login)));
    }
    if (url.pathname === "/helix/streams") {
      return reply([
        { id: "s1", user_id: "1", game_name: "Deadlock", started_at: new Date(startMs - 3_600_000).toISOString() },
        { id: "s2", user_id: "2", game_name: "VALORANT", started_at: new Date(startMs - 3_600_000).toISOString() },
      ]);
    }
    if (url.pathname === "/helix/channels") return reply(opts.channelGame ? [{ game_name: opts.channelGame }] : []);
    if (url.pathname === "/helix/videos") {
      const user = Number(url.searchParams.get("user_id"));
      if (user >= 1 && user <= 4)
        return reply([{ id: String(user * 100), url: `https://www.twitch.tv/videos/${user * 100}`, created_at: new Date(startMs - 3_600_000).toISOString(), duration: "3h", type: "archive", stream_id: `s${user}` }]);
      return reply([]); // "offline" wasn't streaming at all
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
}

const LOBBY: MatchSummary = {
  ...MATCH,
  players: [
    MATCH.players[0],
    ...["deku", "tenzlike", "switcher", "chatter", "offline"].map((name, i) => ({ puuid: `q${i}`, name, tag: "0172", team: "Blue", agent: "Cypher", kills: 0, deaths: 0, assists: 0 })),
  ],
};

test("a channel named like a player counts only if it was streaming VALORANT during the match", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = lobbyFetch({ gql: "ok" });
  try {
    const wrong: WrongGame[] = [];
    const found = await findStreamers(ENV, LOBBY, "me", undefined, undefined, wrong);
    assert.deepEqual(found.map((f) => f.channel.login).sort(), ["switcher", "tenzlike"], JSON.stringify(found));
    assert.deepEqual(
      wrong.map((w) => [w.login, w.verdict]).sort(),
      [["chatter", "other"], ["deku", "other"]],
      "Deadlock / Just Chatting during the match: someone else's stream",
    );
    assert.ok(!found.some((f) => f.channel.login === "offline"), "not live then at all");
  } finally {
    globalThis.fetch = real;
  }
});

test("a saved link to a channel streaming another game is refused too", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = lobbyFetch({ gql: "ok" });
  try {
    // Even one confirmed some other way: deku's channel was plainly on Deadlock.
    const wrong: WrongGame[] = [];
    const found = await findStreamers(ENV, LOBBY, "me", new Map([["q0", "deku"]]), new Set(["q0"]), wrong);
    assert.ok(!found.some((f) => f.puuid === "q0"));
    assert.deepEqual(wrong.find((w) => w.puuid === "q0"), { puuid: "q0", login: "deku", verdict: "other" });
  } finally {
    globalThis.fetch = real;
  }
});

test("without Twitch's game per VOD, a name match falls back to what the channel streams", async () => {
  const real = globalThis.fetch;
  try {
    // The live stream is the VOD covering the match, so its game counts.
    globalThis.fetch = lobbyFetch({ gql: "down", channelGame: "Deadlock" });
    let found = await findStreamers(ENV, LOBBY, "me");
    assert.deepEqual(found.map((f) => f.channel.login), ["tenzlike"], "live on VALORANT; the rest are on Deadlock");
    globalThis.fetch = lobbyFetch({ gql: "down", channelGame: "VALORANT" });
    found = await findStreamers(ENV, LOBBY, "me");
    assert.deepEqual(found.map((f) => f.channel.login).sort(), ["chatter", "switcher", "tenzlike"], "deku is live on Deadlock right now");
    globalThis.fetch = lobbyFetch({ gql: "down" });
    found = await findStreamers(ENV, LOBBY, "me");
    assert.deepEqual(found.map((f) => f.channel.login), ["tenzlike"], "no game known: a name alone isn't enough");
  } finally {
    globalThis.fetch = real;
  }
});
