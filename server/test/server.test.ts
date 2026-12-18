import { test } from "node:test";
import assert from "node:assert/strict";
import { fromHenrikV4, type HMatch } from "../src/match.ts";
import { handleApi, resetHenrikPause, validRiotId } from "../src/index.ts";

const MATCH_ID = "0b6d5e1f-1a2b-4c3d-8e9f-0123456789ab";

/** A small match in HenrikDev v4's shape (fields we don't read are left out). */
const SAMPLE: HMatch = {
  metadata: {
    match_id: MATCH_ID,
    map: { name: "Ascent" },
    queue: { id: "competitive", name: "Competitive" },
    region: "eu",
    started_at: "2026-11-24T19:00:00.000Z",
    game_length_in_ms: 2_100_000,
  },
  players: [
    { puuid: "me", name: "Me", tag: "EUW", team_id: "Blue", agent: { name: "Jett" }, stats: { kills: 20, deaths: 12, assists: 4 } },
    { puuid: "st", name: "streamer_two", tag: "TTV", team_id: "Red", agent: { name: "Omen" }, stats: { kills: 15, deaths: 18, assists: 6 } },
  ],
  teams: [
    { team_id: "Blue", won: true, rounds: { won: 13 } },
    { team_id: "Red", won: false, rounds: { won: 9 } },
  ],
  rounds: [{ id: 0, winning_team: "Blue" }, { id: 1, winning_team: "Red" }, { id: 2, winning_team: null }],
  kills: [
    { round: 1, time_in_match_in_ms: 150_000, time_in_round_in_ms: 40_000, killer: { puuid: "st" }, victim: { puuid: "me" }, weapon: { name: "Vandal" } },
    { round: 0, time_in_match_in_ms: 30_000, time_in_round_in_ms: 25_000, killer: { puuid: "me" }, victim: { puuid: "st" }, weapon: { name: null } },
    { round: 1, time_in_match_in_ms: 130_000, time_in_round_in_ms: 20_000, killer: { puuid: "me" }, victim: { puuid: "st" }, weapon: { name: "Phantom" } },
    // Malformed kill without a victim is dropped.
    { round: 1, time_in_match_in_ms: 140_000, time_in_round_in_ms: 30_000, killer: { puuid: "me" } },
  ],
};

test("converts a HenrikDev match into CrossPOV's format", () => {
  const m = fromHenrikV4(SAMPLE);
  assert.equal(m.id, MATCH_ID);
  assert.equal(m.map, "Ascent");
  assert.equal(m.mode, "Competitive");
  assert.equal(m.players.length, 2);
  assert.deepEqual(m.players[1], { puuid: "st", name: "streamer_two", tag: "TTV", team: "Red", agent: "Omen", kills: 15, deaths: 18, assists: 6 });
  assert.deepEqual(m.teams[0], { id: "Blue", won: true, roundsWon: 13 });
  // Kills sorted by time, bad one dropped.
  assert.deepEqual(m.kills.map((k) => k.atMs), [30_000, 130_000, 150_000]);
  assert.equal(m.kills[0].weapon, null);
  // Round starts derived from kills: match time minus time into the round.
  assert.deepEqual(m.rounds, [
    { index: 0, winner: "Blue", startMs: 5_000 },
    { index: 1, winner: "Red", startMs: 110_000 },
    { index: 2, winner: null, startMs: null },
  ]);
});

test("rejects a match without an id", () => {
  assert.throws(() => fromHenrikV4({ metadata: {} }));
});

test("validates Riot IDs", () => {
  assert.ok(validRiotId("Some Player", "EUW"));
  assert.ok(validRiotId("Ñandú", "1234"));
  assert.ok(!validRiotId("", "EUW"));
  assert.ok(!validRiotId("a/b", "EUW"));
  assert.ok(!validRiotId("name", "E-U"));
  assert.ok(validRiotId("CLOUDEY", "X 3"), "tags can contain spaces");
  assert.ok(!validRiotId("name", " X3"), "but not start or end with one");
  assert.ok(!validRiotId("name", "X3 "));
});

/** Calls the API with a fake upstream; returns status, body and the upstream calls made. */
async function call(path: string, upstream: (url: string, init?: RequestInit) => Response, env: Record<string, string> = { HENRIK_API_KEY: "test-key" }) {
  const calls: { url: string; auth: string | null }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
    return upstream(url, init);
  }) as typeof fetch;
  try {
    const res = await handleApi(new Request("https://crosspov.test" + path), { HENRIK_BASE: "https://upstream.test", ...env });
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("health reports whether match data is configured", async () => {
  const ok = await call("/api/health", () => new Response("{}"));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.matchData, true);
  const missing = await call("/api/health", () => new Response("{}"), {});
  assert.equal(missing.body.matchData, false);
});

test("latest-match calls HenrikDev with the key and returns a summary", async () => {
  const r = await call("/api/latest-match?region=EU&name=Some%20Player&tag=%23EUW", () => Response.json({ status: 200, data: [SAMPLE] }));
  assert.equal(r.status, 200);
  assert.equal((r.body.match as { id: string }).id, MATCH_ID);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, "https://upstream.test/valorant/v4/matches/eu/pc/Some%20Player/EUW?size=5");
  assert.equal(r.calls[0].auth, "test-key");
});

test("latest-match skips deathmatches and skirmishes played after a real match", async () => {
  const dm = (id: string, queue: { id: string; name: string }) => ({ ...SAMPLE, metadata: { ...SAMPLE.metadata, match_id: id, queue } });
  // Skirmish as VALORANT reports it: a custom game on a "Skirmish A" map.
  const sk = { ...SAMPLE, metadata: { ...SAMPLE.metadata, match_id: "sk-2", queue: { id: "", name: "Custom Game" }, map: { name: "Skirmish A" } } };
  const data = [dm("dm-1", { id: "deathmatch", name: "Deathmatch" }), dm("tdm-1", { id: "hurm", name: "Team Deathmatch" }), dm("sk-1", { id: "skirmish", name: "Skirmish" }), sk, SAMPLE];
  const r = await call("/api/latest-match?region=eu&name=a&tag=b", () => Response.json({ status: 200, data }));
  assert.equal((r.body.match as { id: string }).id, MATCH_ID);
  const only = await call("/api/latest-match?region=eu&name=c&tag=d", () => Response.json({ status: 200, data: [data[0]] }));
  assert.equal(only.status, 200, "all deathmatches: the newest comes back and the app skips it");
  assert.equal((only.body.match as { mode: string }).mode, "Deathmatch");
});

test("latest-match explains bad input and upstream problems", async () => {
  const bad = await call("/api/latest-match?region=mars&name=a&tag=b", () => new Response("{}"));
  assert.equal(bad.status, 400);
  assert.equal(bad.calls.length, 0);

  const notFound = await call("/api/latest-match?region=eu&name=nobody&tag=000", () => new Response("{}", { status: 404 }));
  assert.equal(notFound.status, 404);

  const busy = await call("/api/latest-match?region=eu&name=a&tag=b", () => new Response("{}", { status: 429 }));
  assert.equal(busy.status, 429);
  resetHenrikPause();

  const noKey = await call("/api/latest-match?region=eu&name=a&tag=b", () => new Response("{}"), {});
  assert.equal(noKey.status, 503);
  assert.equal(noKey.calls.length, 0);
});

test("latest-match finds an account that's on another region", async () => {
  // Asked for EU; HenrikDev errors there, the account is on NA, and NA has the match.
  const r = await call("/api/latest-match?region=eu&name=Wanderer&tag=X%203", (url) => {
    if (url.includes("/v4/matches/eu/")) return new Response("{}", { status: 500 });
    if (url.includes("/v1/account/")) return Response.json({ status: 200, data: { region: "na" } });
    if (url.includes("/v4/matches/na/")) return Response.json({ status: 200, data: [SAMPLE] });
    return new Response("{}", { status: 404 });
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.accountRegion, "na");
  assert.equal((r.body.match as { id: string }).id, MATCH_ID);
  assert.ok(r.calls.some((c) => c.url.endsWith("/valorant/v1/account/Wanderer/X%203")));

  // Same region, really not there: say so plainly.
  const missing = await call("/api/latest-match?region=eu&name=Nobody&tag=000", (url) =>
    url.includes("/v1/account/") ? Response.json({ status: 200, data: { region: "eu" } }) : new Response("{}", { status: 404 }),
  );
  assert.equal(missing.status, 404);
  assert.match(String(missing.body.error), /couldn't find Nobody#000 in Europe/);
});

test("avatars pass only Twitch profile pictures through", async () => {
  const pic = "https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-70x70.png";
  const ok = await fetchAvatar(`/api/avatar?u=${encodeURIComponent(pic)}`, () => new Response("png", { headers: { "content-type": "image/png" } }));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.equal(ok.calls[0], pic);
  const other = await fetchAvatar(`/api/avatar?u=${encodeURIComponent("https://evil.test/x.png")}`, () => new Response("x"));
  assert.equal(other.status, 400);
  assert.equal(other.calls.length, 0, "never fetches anything else");
  const notImage = await fetchAvatar(`/api/avatar?u=${encodeURIComponent(pic)}`, () => new Response("<html>", { headers: { "content-type": "text/html" } }));
  assert.equal(notImage.status, 404);
});

async function fetchAvatar(path: string, upstream: (url: string) => Response) {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return upstream(String(input));
  }) as typeof fetch;
  try {
    const res = await handleApi(new Request("https://crosspov.test" + path), {});
    return { status: res.status, headers: res.headers, calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("match by id validates the id", async () => {
  const bad = await call("/api/match/eu/not-an-id", () => new Response("{}"));
  assert.equal(bad.status, 400);
  const ok = await call(`/api/match/eu/${MATCH_ID}`, () => Response.json({ status: 200, data: SAMPLE }));
  assert.equal(ok.status, 200);
  assert.equal(ok.calls[0].url, `https://upstream.test/valorant/v4/match/eu/${MATCH_ID}`);
});

test("unknown routes and methods", async () => {
  assert.equal((await call("/api/nope", () => new Response("{}"))).status, 404);
  const res = await handleApi(new Request("https://crosspov.test/api/health", { method: "POST" }), {});
  assert.equal(res.status, 405);
});

test("limits each visitor to 60 lookups a minute", async () => {
  const { rateLimited } = await import("../src/index.ts");
  const t = 1_000_000;
  for (let i = 0; i < 60; i++) assert.equal(rateLimited("9.9.9.9", t + i), false);
  assert.equal(rateLimited("9.9.9.9", t + 61), true, "61st in a minute is refused");
  assert.equal(rateLimited("8.8.8.8", t + 61), false, "other visitors unaffected");
  assert.equal(rateLimited("9.9.9.9", t + 61_000 + 70), false, "allowed again after a minute");
});

test("www goes to the main domain, keeping the path", async () => {
  const { wwwRedirect } = await import("../src/index.ts");
  assert.equal(wwwRedirect(new URL("https://www.crosspov.com/privacy?x=1")), "https://crosspov.com/privacy?x=1");
  assert.equal(wwwRedirect(new URL("https://crosspov.com/demo")), null);
  assert.equal(wwwRedirect(new URL("https://crosspov.batainehsaeed1.workers.dev/")), null);
});

import { clientVersion, compareVersions, outdated, parseLatest } from "../src/appVersion.ts";

test("reads the app version from the user agent", () => {
  assert.equal(clientVersion("CrossPOV/1.4.2"), "1.4.2");
  assert.equal(clientVersion("ureq/3.5.2"), "0.0.0", "builds from before auto-update count as oldest");
  assert.equal(clientVersion("Mozilla/5.0 (Windows NT 10.0)"), null, "browsers are never blocked");
  assert.equal(clientVersion(null), null);
});

test("blocks old app versions once the newest release has been out for a while", () => {
  const now = Date.parse("2026-11-24T20:00:00Z");
  const latest = parseLatest({ version: "0.2.0", pub_date: "2026-11-24T08:00:00Z" });
  assert.deepEqual(latest, { version: "0.2.0", publishedMs: Date.parse("2026-11-24T08:00:00Z") });
  assert.match(outdated("0.1.0", latest, now) ?? "", /update to v0\.2\.0/);
  assert.equal(outdated("0.2.0", latest, now), null);
  assert.equal(outdated("0.3.0", latest, now), null);
  assert.equal(outdated(null, latest, now), null);
  assert.equal(outdated("0.1.0", null, now), null, "no release info: let everyone in");
  const fresh = parseLatest({ version: "0.2.0", pub_date: "2026-11-24T19:00:00Z" });
  assert.equal(outdated("0.1.0", fresh, now), null, "grace period while running apps update");
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.equal(parseLatest({ version: "nope" }), null);
});

test("an out-of-date app gets 426 instead of match data", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ version: "9.0.0", pub_date: "2020-01-01T00:00:00Z" }))) as typeof fetch;
  try {
    const req = new Request("https://crosspov.com/api/latest-match?region=eu&name=A&tag=B", { headers: { "user-agent": "CrossPOV/0.1.0" } });
    const res = await handleApi(req, {});
    assert.equal(res.status, 426);
    const body = (await res.json()) as { updateRequired?: boolean };
    assert.equal(body.updateRequired, true);
    const health = await handleApi(new Request("https://crosspov.com/api/health", { headers: { "user-agent": "CrossPOV/0.1.0" } }), {});
    assert.equal(health.status, 200, "health stays open");
  } finally {
    globalThis.fetch = realFetch;
  }
});

import { collapseSlashes } from "../src/index.ts";

test("double slashes in a path serve the normal file", () => {
  assert.equal(collapseSlashes(new URL("https://crosspov.com//riot.txt")), "https://crosspov.com/riot.txt");
  assert.equal(collapseSlashes(new URL("https://crosspov.com/riot.txt")), null);
});

import { withSecurityHeaders } from "../src/index.ts";

test("website responses carry security headers", () => {
  const res = withSecurityHeaders(new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("content-type"), "text/html", "keeps the original headers");
});


test("a 'too many requests' from match data pauses calls instead of piling on", async () => {
  resetHenrikPause();
  const busy = await call("/api/latest-match?region=eu&name=A&tag=B", () => new Response("{}", { status: 429, headers: { "retry-after": "20" } }));
  assert.equal(busy.status, 429);
  assert.match(String(busy.body.error), /try again/);
  const after = await call("/api/latest-match?region=eu&name=C&tag=D", () => Response.json({ status: 200, data: [SAMPLE] }));
  assert.equal(after.status, 429, "still cooling down");
  assert.equal(after.calls.length, 0, "no request sent to match data during the pause");
  resetHenrikPause();
  const ok = await call("/api/latest-match?region=eu&name=C&tag=D", () => Response.json({ status: 200, data: [SAMPLE] }));
  assert.equal(ok.status, 200);
});

test("the same match asked for twice at once is fetched once", async () => {
  resetHenrikPause();
  let upstream = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    upstream++;
    await new Promise((r) => setTimeout(r, 20));
    return Response.json({ status: 200, data: SAMPLE });
  }) as typeof fetch;
  try {
    const env = { HENRIK_API_KEY: "k", HENRIK_BASE: "https://upstream.test" };
    const path = `https://crosspov.test/api/match/eu/${MATCH_ID}`;
    const [a, b] = await Promise.all([handleApi(new Request(path), env), handleApi(new Request(path), env)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(upstream, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

import { downloadRedirect, rewriteFeed } from "../src/index.ts";

test("downloads come from crosspov.com itself, never a link to where they're hosted", async () => {
  assert.equal(await downloadRedirect("/demo", {}), null);
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const setup = "https://github.com/SaeedBataineh/CrossPOV/releases/download/v9.9.9/CrossPOV_9.9.9_x64-setup.exe";
  globalThis.fetch = (async (u: RequestInfo | URL) => {
    asked.push(String(u));
    if (String(u).endsWith("latest.json")) return Response.json({ version: "9.9.9", platforms: { "windows-x86_64": { url: setup } } });
    return new Response("MZ fake exe", { headers: { "content-length": "11" } });
  }) as typeof fetch;
  try {
    const exe = (await downloadRedirect("/download", {}))!;
    assert.equal(exe.status, 200);
    assert.equal(exe.headers.get("location"), null, "no redirect to GitHub");
    assert.equal(exe.headers.get("content-disposition"), 'attachment; filename="CrossPOV.exe"');
    assert.equal(await exe.text(), "MZ fake exe");
    assert.ok(asked.includes("https://github.com/SaeedBataineh/CrossPOV/releases/download/v9.9.9/CrossPOV.exe"), "the newest version's own file, which can be kept");
    const inst = (await downloadRedirect("/download/installer/", {}))!;
    assert.equal(inst.headers.get("content-disposition"), 'attachment; filename="CrossPOV_9.9.9_x64-setup.exe"');
  } finally {
    globalThis.fetch = realFetch;
  }
  globalThis.fetch = (async () => Response.json({ platforms: { "windows-x86_64": { url: "https://evil.example/x.exe" } } })) as typeof fetch;
  try {
    const safe = (await downloadRedirect("/download/installer", {}))!;
    assert.equal(safe.status, 503, "only our own release files are ever handed out");
  } finally {
    globalThis.fetch = realFetch;
  }
  globalThis.fetch = (async () => new Response("nope", { status: 404 })) as typeof fetch;
  try {
    assert.equal((await downloadRedirect("/download", {}))!.status, 503, "a missing file is an error page, not a GitHub link");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("version endpoint reports the newest release", async () => {
  const r = await call("/api/version", () => Response.json({ version: "0.4.2", pub_date: "2026-11-24T20:41:51Z", platforms: {} }), { LATEST_JSON_URL: "https://feed.test/latest.json" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { version: "0.4.2", releasedAt: "2026-11-24T20:41:51.000Z" });
});

test("recent matches lists ids from HenrikDev's stored matches", async () => {
  resetHenrikPause();
  const r = await call("/api/recent-matches?region=eu&name=A&tag=B", () =>
    Response.json({ status: 200, data: [{ meta: { id: MATCH_ID, map: { name: "Ascent" }, mode: "Competitive", started_at: "2026-11-24T19:00:00.000Z" } }, { meta: { id: "bad" } }] }),
  );
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.matches, [{ id: MATCH_ID, map: "Ascent", mode: "Competitive", startedAt: "2026-11-24T19:00:00.000Z" }]);
  assert.match(r.calls[0].url, /\/valorant\/v1\/stored-matches\/eu\/A\/B\?size=10$/);
});

import { answerAad, eliminations, requestAad, scannerMatch, scannerStreams, scannerVerify, seal, sign, unseal } from "../src/scanner.ts";

const SKEY = "k".repeat(40);
/** The scanner's answer to a request, sealed to it as tools/scanner/api.py does. */
async function sealedAnswer(init: RequestInit | undefined, body: unknown): Promise<Response> {
  const h = new Headers(init?.headers);
  return new Response(await seal(SKEY, JSON.stringify(body), answerAad(h.get("x-crosspov-time")!, h.get("x-crosspov-signature")!)));
}
/** What a sealed request said. */
async function openedRequest(init: RequestInit | undefined, path: string): Promise<Record<string, unknown>> {
  const h = new Headers(init?.headers);
  return JSON.parse(await unseal(SKEY, String(init?.body), requestAad(h.get("x-crosspov-time")!, "POST", path)));
}

test("scanner traffic is sealed both ways, and matches the VPS", async () => {
  // Sealed by tools/scanner/api.py seal(b"k" * 40, ..., "res.1700000000.abc").
  const fromPython = "4iwTW0OZE9psdxIkgL+v/6ylgTBw4EkNPFuZ6AlzRw5uvjBQVmDiVNpGI+js";
  assert.equal(await unseal(SKEY, fromPython, "res.1700000000.abc"), '{"from":"python"}');
  await assert.rejects(unseal(SKEY, fromPython, "res.1700000000.other"), "an answer sealed for another request doesn't open");
  await assert.rejects(unseal("x".repeat(40), fromPython, "res.1700000000.abc"), "nor with another key");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ status: "done", streams: [{ login: "injected", team: "Red" }] })) as typeof fetch;
  try {
    const m = fromHenrikV4(SAMPLE);
    const full = { ...m, rounds: [0, 1, 2, 3, 4].map((i) => ({ index: i, winner: "Blue", startMs: i * 100_000 })) };
    assert.equal((await scannerStreams({ SCANNER_URL: "http://vps.test:8787", SCANNER_KEY: SKEY }, full)).status, "error", "an unsealed answer (someone on the way) is never believed");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("scanner requests are signed exactly like the VPS checks them", async () => {
  // Value computed by tools/scanner/api.py signature() for the same inputs.
  assert.equal(await sign("k".repeat(40), "1700000000", "POST", "/match", '{"a":1}'), "fe3a6c3e5075baa69bf7cfd09bea71a3d7e53bf7404debe10e4cad3fec78b58a");
});

test("scanner gets the score timeline only, and is skipped when not set up", async () => {
  const m = fromHenrikV4(SAMPLE);
  assert.equal(scannerMatch(m), null, "too few rounds to match on");
  const full = { ...m, rounds: [0, 1, 2, 3, 4].map((i) => ({ index: i, winner: "Blue", startMs: i * 100_000 })) };
  const body = scannerMatch(full)!;
  assert.deepEqual(body.teams, ["Blue", "Red"]);
  assert.equal(body.rounds.length, 5);
  assert.ok(!("players" in body), "no player data leaves the server");
  assert.deepEqual(await scannerStreams({}, full), { status: "off", streams: [] });
  const realFetch = globalThis.fetch;
  let sent: RequestInit | undefined;
  globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    sent = init;
    return sealedAnswer(init, { status: "done", streams: [{ login: "streamer_x", team: "Red", delaySec: 30 }, { login: "bad login!", team: "Red" }] });
  }) as typeof fetch;
  try {
    const r = await scannerStreams({ SCANNER_URL: "http://vps.test:8787", SCANNER_KEY: "k".repeat(40) }, full);
    assert.deepEqual(r.streams.map((s) => s.login), ["streamer_x"], "odd logins are dropped");
    assert.ok(new Headers(sent?.headers).get("x-crosspov-signature"));
    assert.equal(new Headers(sent?.headers).get("x-crosspov-enc"), "1");
    assert.ok(!String(sent?.body).includes("startedAt"), "the match isn't readable on the way");
    assert.ok("startedAt" in (await openedRequest(sent, "/match")));
  } finally {
    globalThis.fetch = realFetch;
  }
  globalThis.fetch = (async () => { throw new Error("down"); }) as typeof fetch;
  try {
    assert.equal((await scannerStreams({ SCANNER_URL: "http://vps.test:8787", SCANNER_KEY: "k".repeat(40) }, full)).status, "error", "a down scanner never breaks streamer checks");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a hand-linked channel is checked against its VOD's scoreboard", async () => {
  const m = fromHenrikV4(SAMPLE);
  const full = { ...m, rounds: [0, 1, 2, 3, 4].map((i) => ({ index: i, winner: "Blue", startMs: i * 100_000 })) };
  const env = { SCANNER_URL: "http://vps.test:8787", SCANNER_KEY: "k".repeat(40) };
  assert.deepEqual(await scannerVerify({}, full, "someone", "Blue"), { verdict: "off" });
  assert.deepEqual(await scannerVerify(env, m, "someone", "Blue"), { verdict: "unknown" }, "no round score to read");
  const realFetch = globalThis.fetch;
  let sent: Record<string, unknown> = {};
  let path = "";
  const answer = (body: unknown) => {
    globalThis.fetch = (async (u: RequestInfo | URL, init?: RequestInit) => {
      path = new URL(String(u)).pathname;
      sent = await openedRequest(init, path);
      return sealedAnswer(init, body);
    }) as typeof fetch;
  };
  try {
    answer({ status: "pending" });
    assert.deepEqual(await scannerVerify(env, full, "wtfslump", "Blue"), { verdict: "pending" });
    assert.equal(path, "/verify");
    assert.deepEqual([sent.login, sent.team], ["wtfslump", "Blue"]);
    answer({ status: "done", verdict: "different", checked: 4, agreed: 0 });
    assert.deepEqual(await scannerVerify(env, full, "wtfslump", "Blue"), { verdict: "different", delaySec: null });
    answer({ status: "done", verdict: "match", shiftSec: 74 });
    assert.deepEqual(await scannerVerify(env, full, "x_streamer", "Blue"), { verdict: "match", delaySec: 74 });
    await scannerVerify(env, full, "x_streamer", "Blue", "shift");
    assert.equal(sent.mode, "shift");
    answer({ status: "done", verdict: "match", shiftSec: 9999 });
    assert.equal((await scannerVerify(env, full, "x_streamer", "Blue")).delaySec, null, "silly shifts are ignored");
    answer({ status: "done", verdict: "something new" });
    assert.equal((await scannerVerify(env, full, "x_streamer", "Blue")).verdict, "unknown");
    globalThis.fetch = (async () => { throw new Error("down"); }) as typeof fetch;
    assert.equal((await scannerVerify(env, full, "x_streamer", "Blue")).verdict, "unknown", "a down scanner never blocks a link");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("rounds that ended by elimination are sent with the time they were decided", () => {
  const players = ["a1", "a2", "b1", "b2"].map((p) => ({ puuid: p, name: p, tag: "x", team: p[0] === "a" ? "A" : "B", agent: "Jett", kills: 0, deaths: 0, assists: 0 }));
  const kill = (round: number, atMs: number, killer: string, victim: string) => ({ round, atMs, inRoundMs: 0, killer, victim, weapon: null });
  const m = {
    id: "m", map: "Summit", mode: "Competitive", region: "na", startedAt: "2026-11-24T15:25:04Z", lengthMs: 600_000,
    teams: [{ id: "A", won: true, roundsWon: 2 }, { id: "B", won: false, roundsWon: 1 }],
    players,
    rounds: [
      { index: 0, winner: "A", startMs: 0 },
      { index: 1, winner: "B", startMs: 100_000 },
      { index: 2, winner: "A", startMs: 200_000 },
    ],
    kills: [
      kill(0, 30_000, "a1", "b1"), kill(0, 41_000, "a2", "b2"), // round 1: both of B dead at 41 s
      kill(1, 130_000, "b1", "a1"), // round 2: only one of A died (spike): not an elimination
      kill(2, 230_000, "b1", "a1"), kill(2, 240_000, "a2", "b1"), kill(2, 252_000, "a2", "b2"),
    ],
  };
  assert.deepEqual(eliminations(m, [0, 1, 2]), [{ decidedMs: 41_000, round: 0 }, { decidedMs: 252_000, round: 2 }]);
  assert.equal(scannerMatch(m), null, "fewer than 4 rounds: nothing sent");
});

test("release files and the update feed are served from crosspov.com", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const gh = "https://github.com/SaeedBataineh/CrossPOV/releases/download/";
  const feed = {
    version: "1.2.3",
    pub_date: "2026-11-24T20:41:51Z",
    platforms: {
      "windows-x86_64": { url: `${gh}v1.2.3/CrossPOV_1.2.3_x64-setup.exe`, signature: "sig1" },
      "windows-x86_64-single": { url: `${gh}v1.2.3/CrossPOV.exe`, signature: "sig2" },
    },
  };
  globalThis.fetch = (async (u: RequestInfo | URL) => {
    asked.push(String(u));
    if (String(u).endsWith("latest.json")) return Response.json(feed);
    return new Response("MZ tool", { headers: { "content-length": "7" } });
  }) as typeof fetch;
  try {
    const tool = (await downloadRedirect("/files/tools/ffmpeg-0123456789abcdef.exe", {}))!;
    assert.equal(tool.status, 200);
    assert.equal(await tool.text(), "MZ tool");
    assert.equal(asked.at(-1), `${gh}tools/ffmpeg-0123456789abcdef.exe`);
    const obs = (await downloadRedirect("/files/tools/obs-slim-0123456789abcdef.zip", {}))!;
    assert.equal(obs.status, 200, "the slim OBS, among the tools");
    assert.equal(obs.headers.get("content-type"), "application/zip");
    for (const bad of ["/files/tools/../x.exe", "/files/latest/CrossPOV.exe", "/files/v1.2.3/notes.txt", "/files/main/x.exe", "/files/v1.2.3/x.zip"]) {
      assert.equal(await downloadRedirect(bad, {}), null, bad);
    }
    const res = (await downloadRedirect("/update/latest.json", {}))!;
    assert.equal(res.status, 200);
    const body = (await res.json()) as typeof feed;
    assert.equal(body.platforms["windows-x86_64-single"].url, "https://crosspov.com/files/v1.2.3/CrossPOV.exe");
    assert.equal(body.platforms["windows-x86_64-single"].signature, "sig2", "signatures are untouched");
    assert.equal(body.version, "1.2.3");
  } finally {
    globalThis.fetch = realFetch;
  }
  // Anything unexpected: no feed at all, so apps use GitHub's.
  assert.equal(rewriteFeed({ ...feed, platforms: { x: { url: "https://evil.example/x.exe", signature: "s" } } }), null);
  assert.equal(rewriteFeed({ ...feed, platforms: { x: { url: `${gh}v1.2.3/CrossPOV.exe` } } }), null);
  assert.equal(rewriteFeed({ platforms: {} }), null);
});

test("Cloudflare's shared rate limiters refuse a visitor over the limit, costly requests sooner", async () => {
  const { costly } = await import("../src/index.ts");
  assert.ok(costly("/api/latest-match") && costly("/api/recent-matches") && costly("/api/match/eu/abc/channel"));
  assert.ok(!costly("/api/match/eu/abc") && !costly("/api/match/eu/abc/streamers") && !costly("/api/version"));
  const asked: string[] = [];
  const limiter = (ok: boolean, name: string) => ({ limit: async ({ key }: { key: string }) => (asked.push(`${name}:${key}`), { success: ok }) });
  const get = (path: string, env: Record<string, unknown>, ip: string) =>
    handleApi(new Request(`https://crosspov.com${path}`, { headers: { "cf-connecting-ip": ip } }), env as never);
  assert.equal((await get("/api/version", { API_LIMIT: limiter(false, "api") }, "7.7.7.1")).status, 429);
  assert.equal((await get("/api/latest-match?region=eu&name=a&tag=b", { API_LIMIT: limiter(true, "api"), COSTLY_LIMIT: limiter(false, "costly") }, "7.7.7.2")).status, 429);
  assert.notEqual((await get("/api/match/eu/not-an-id", { API_LIMIT: limiter(true, "api"), COSTLY_LIMIT: limiter(false, "costly") }, "7.7.7.3")).status, 429, "cheap requests skip the costly limit");
  const broken = { limit: async () => { throw new Error("limiter down"); } };
  assert.notEqual((await get("/api/match/eu/not-an-id", { API_LIMIT: broken }, "7.7.7.4")).status, 429, "a broken limiter lets requests through");
  assert.ok(asked.includes("api:7.7.7.1") && asked.includes("costly:7.7.7.2"), "counted per visitor IP");
});

test("the website's fingerprinted build files are kept for a year, pages are not", async () => {
  const { cacheBuildFiles } = await import("../src/index.ts");
  const ok = () => new Response("x", { headers: { "cache-control": "public, max-age=0, must-revalidate" } });
  assert.equal(cacheBuildFiles("/_next/static/chunks/app-1a2b.js", ok()).headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(cacheBuildFiles("/", ok()).headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.equal(cacheBuildFiles("/_next/static/x.js", new Response("", { status: 404 })).headers.get("cache-control"), null, "a missing file isn't kept");
});

test("a name-only link to a channel streaming another game isn't shown, saved, or kept", async () => {
  const env = {
    HENRIK_API_KEY: "test-key",
    HENRIK_BASE: "https://upstream.test",
    TWITCH_CLIENT_ID: "cid",
    TWITCH_CLIENT_SECRET: "secret",
    TWITCH_API_BASE: "https://api.test",
    TWITCH_AUTH_BASE: "https://id.test",
    TWITCH_GQL_BASE: "https://gql.test",
    SCANNER_URL: "http://vps.test:8787",
    SCANNER_KEY: SKEY,
  };
  const start = Date.parse("2026-11-24T19:00:00.000Z"); // SAMPLE's start
  // With `verdict`: a match long enough for the scanner to check, answering this about the channel's VOD.
  const run = async (game: string, link: { source: string }, verdict?: string, id = MATCH_ID) => {
    const data: HMatch = verdict
      ? {
          ...SAMPLE,
          metadata: { ...SAMPLE.metadata!, match_id: id },
          rounds: [0, 1, 2, 3, 4].map((r) => ({ id: r, winning_team: r % 2 ? "Red" : "Blue" })),
          kills: [0, 1, 2, 3, 4].map((r) => ({ round: r, time_in_match_in_ms: r * 100_000 + 60_000, time_in_round_in_ms: 55_000, killer: { puuid: "me" }, victim: { puuid: "st" }, weapon: { name: "Vandal" } })),
        }
      : SAMPLE;
    const scanner: Record<string, Record<string, unknown>> = {};
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const reply = (data: unknown) => Response.json({ data });
      if (url.host === "upstream.test") return Response.json({ data });
      if (url.host === "vps.test:8787") {
        scanner[url.pathname] = await openedRequest(init, url.pathname);
        if (url.pathname === "/links/lookup") return sealedAnswer(init, { links: [{ puuid: "st", login: "streamer_two", userId: "5", kind: "main", ...link }] });
        if (url.pathname === "/match") return sealedAnswer(init, { status: "done", streams: [] });
        if (url.pathname === "/verify" && verdict) return sealedAnswer(init, { status: "done", verdict, shiftSec: 71 });
        return sealedAnswer(init, url.pathname === "/links/forget" ? { removed: 1 } : { saved: 1 });
      }
      if (url.host === "id.test") return Response.json({ access_token: "tok", expires_in: 3600 });
      if (url.host === "gql.test") return Response.json({ data: { v0: { game: { name: game }, moments: { edges: [] } } } });
      if (url.pathname === "/helix/users") return reply([{ id: "5", login: "streamer_two", display_name: "streamer_two" }]);
      if (url.pathname === "/helix/streams") return reply([{ id: "s5", user_id: "5", game_name: game, started_at: new Date(start - 3_600_000).toISOString() }]);
      if (url.pathname === "/helix/videos")
        return reply([{ id: "905", url: "https://www.twitch.tv/videos/905", created_at: new Date(start - 3_600_000).toISOString(), duration: "3h", type: "archive", stream_id: "s5" }]);
      throw new Error("unexpected " + url);
    }) as typeof fetch;
    try {
      const res = await handleApi(new Request(`https://crosspov.test/api/match/eu/${id}/streamers?me=me`), env);
      return { status: res.status, body: (await res.json()) as { streamers: { channel: { login: string } }[] }, scanner };
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  // The reported case: a "deku" channel streaming Deadlock, saved for a player called deku.
  const deadlock = await run("Deadlock", { source: "name" });
  assert.equal(deadlock.status, 200);
  assert.deepEqual(deadlock.body.streamers, [], "not shown as the player's stream");
  assert.equal(deadlock.scanner["/links/save"], undefined, "not saved as theirs");
  assert.deepEqual(deadlock.scanner["/links/forget"], { links: [{ puuid: "st", login: "streamer_two" }] }, "the wrong saved link is cleared");

  // A link confirmed from the VOD's scoreboard is refused for this match but never forgotten.
  const confirmed = await run("Deadlock", { source: "scoreboard" });
  assert.deepEqual(confirmed.body.streamers, []);
  assert.equal(confirmed.scanner["/links/forget"], undefined);

  // The real thing: same name, streaming VALORANT.
  const valorant = await run("VALORANT", { source: "name" });
  assert.deepEqual(valorant.body.streamers.map((s) => s.channel.login), ["streamer_two"]);
  assert.equal(valorant.scanner["/links/forget"], undefined);
  assert.deepEqual((valorant.scanner["/links/save"]?.links as { login: string }[]).map((l) => l.login), ["streamer_two"]);

  // The reported case: a saved (scoreboard) link to a channel streaming VALORANT,
  // but another match: its VOD's scoreboard shows other scores.
  const elsewhere = await run("VALORANT", { source: "scoreboard" }, "different", "0b6d5e1f-1a2b-4c3d-8e9f-0123456789b1");
  assert.equal(elsewhere.scanner["/verify"]?.mode, "check", "every found channel's VOD must show this match");
  assert.deepEqual(elsewhere.body.streamers, [], "not clipped");
  assert.deepEqual(elsewhere.scanner["/links/forget"], { links: [{ puuid: "st", login: "streamer_two", proven: true }] }, "and no longer linked");
  const confirmedAgain = await run("VALORANT", { source: "scoreboard" }, "match", "0b6d5e1f-1a2b-4c3d-8e9f-0123456789b2");
  assert.deepEqual(confirmedAgain.body.streamers.map((s) => s.channel.login), ["streamer_two"]);
  assert.equal(confirmedAgain.scanner["/links/forget"], undefined);
});

test("a scanner find whose HUD showed their agent becomes that player's streamer, with nobody asked to pick", async () => {
  const { playerForStream, scannerLineup } = await import("../src/scanner.ts");
  const start = Date.parse("2026-11-24T19:00:00.000Z");
  const match: HMatch = {
    ...SAMPLE,
    players: [
      ...SAMPLE.players!,
      { puuid: "hid", name: "Hidden Name", tag: "0000", team_id: "Red", agent: { name: "KAY/O" }, stats: { kills: 1, deaths: 1, assists: 1 } },
    ],
    rounds: [0, 1, 2, 3, 4].map((id) => ({ id, winning_team: id % 2 ? "Red" : "Blue" })),
    kills: [0, 1, 2, 3, 4].map((r) => ({ round: r, time_in_match_in_ms: r * 100_000 + 60_000, time_in_round_in_ms: 55_000, killer: { puuid: "me" }, victim: { puuid: "hid" }, weapon: { name: "Vandal" } })),
  };
  const m = fromHenrikV4(match);
  assert.equal(playerForStream(m, { login: "x", team: "Red", agent: "kayo" }), "hid", "agent names compared loosely");
  assert.equal(playerForStream(m, { login: "x", team: "Blue", agent: "KAY/O" }), null, "wrong team");
  assert.equal(playerForStream(m, { login: "x", team: "Red" }), null, "no agent: still a suggestion");
  assert.deepEqual(scannerLineup(m).find((p) => p.agent === "KAY/O"), { team: "Red", agent: "KAY/O", deathsMs: [60_000, 160_000, 260_000, 360_000, 460_000] });
  assert.ok(!JSON.stringify(scannerLineup(m)).includes("hid"), "no player ids or names go to the scanner");

  const env = {
    HENRIK_API_KEY: "test-key",
    HENRIK_BASE: "https://upstream.test",
    TWITCH_CLIENT_ID: "cid",
    TWITCH_CLIENT_SECRET: "secret",
    TWITCH_API_BASE: "https://api.test",
    TWITCH_AUTH_BASE: "https://id.test",
    TWITCH_GQL_BASE: "https://gql.test",
    SCANNER_URL: "http://vps.test:8787",
    SCANNER_KEY: SKEY,
  };
  const run = async (agent: string | undefined, id: string) => {
    const scanner: Record<string, Record<string, unknown>> = {};
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const reply = (data: unknown) => Response.json({ data });
      if (url.host === "upstream.test") return Response.json({ data: { ...match, metadata: { ...match.metadata, match_id: id } } });
      if (url.host === "vps.test:8787") {
        scanner[url.pathname] = await openedRequest(init, url.pathname);
        if (url.pathname === "/links/lookup") return sealedAnswer(init, { links: [] });
        if (url.pathname === "/match") return sealedAnswer(init, { status: "done", streams: [{ login: "hiddenstreamer", team: "Red", delaySec: 40, agent }] });
        if (url.pathname === "/verify") return sealedAnswer(init, { status: "done", verdict: "match", shiftSec: 40 });
        return sealedAnswer(init, { saved: 1 });
      }
      if (url.host === "id.test") return Response.json({ access_token: "tok", expires_in: 3600 });
      if (url.host === "gql.test") return Response.json({ data: { v0: { game: { name: "VALORANT" }, moments: { edges: [] } } } });
      if (url.pathname === "/helix/users") return reply(url.searchParams.getAll("login").includes("hiddenstreamer") ? [{ id: "7", login: "hiddenstreamer", display_name: "HiddenStreamer" }] : []);
      if (url.pathname === "/helix/streams") return reply([{ id: "s7", user_id: "7", game_name: "VALORANT", started_at: new Date(start - 3_600_000).toISOString() }]);
      if (url.pathname === "/helix/videos")
        return reply([{ id: "907", url: "https://www.twitch.tv/videos/907", created_at: new Date(start - 3_600_000).toISOString(), duration: "3h", type: "archive", stream_id: "s7" }]);
      throw new Error("unexpected " + url);
    }) as typeof fetch;
    try {
      const res = await handleApi(new Request(`https://crosspov.test/api/match/eu/${id}/streamers?me=me`), env);
      return { status: res.status, body: (await res.json()) as { streamers: { puuid: string; channel: { login: string }; verify?: { verdict: string; delaySec: number } }[]; suggested: { login: string }[] }, scanner };
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  const named = await run("KAY/O", "0b6d5e1f-1a2b-4c3d-8e9f-0123456789a1");
  assert.equal(named.status, 200);
  assert.deepEqual(named.body.streamers.map((s) => [s.puuid, s.channel.login]), [["hid", "hiddenstreamer"]]);
  assert.deepEqual(named.body.streamers[0].verify, { verdict: "match", delaySec: 40 }, "the scanner's measured delay places the clips");
  assert.deepEqual(named.body.suggested, []);
  assert.deepEqual(named.scanner["/links/save"], { links: [{ puuid: "hid", login: "hiddenstreamer", userId: "7", kind: "smurf", source: "scoreboard" }] }, "found by account next time");
  assert.ok(Array.isArray(named.scanner["/match"].lineup));

  const unknown = await run(undefined, "0b6d5e1f-1a2b-4c3d-8e9f-0123456789a2");
  assert.deepEqual(unknown.body.streamers, []);
  assert.deepEqual(unknown.body.suggested.map((s) => s.login), ["hiddenstreamer"], "agent unclear: the user picks, as before");
});

test("a streamer who saves no VODs is clipped from the VPS recording", async () => {
  const start = Date.parse("2026-11-24T19:00:00.000Z");
  const REC = "0123456789abcdef0123456789abcdef";
  const match: HMatch = {
    ...SAMPLE,
    players: [
      ...SAMPLE.players!,
      { puuid: "hid", name: "Hidden Name", tag: "0000", team_id: "Red", agent: { name: "Chamber" }, stats: { kills: 1, deaths: 1, assists: 1 } },
    ],
    rounds: [0, 1, 2, 3, 4].map((id) => ({ id, winning_team: id % 2 ? "Red" : "Blue" })),
    kills: [0, 1, 2, 3, 4].map((r) => ({ round: r, time_in_match_in_ms: r * 100_000 + 60_000, time_in_round_in_ms: 55_000, killer: { puuid: "me" }, victim: { puuid: "hid" }, weapon: { name: "Vandal" } })),
  };
  const env = {
    HENRIK_API_KEY: "test-key",
    HENRIK_BASE: "https://upstream.test",
    TWITCH_CLIENT_ID: "cid",
    TWITCH_CLIENT_SECRET: "secret",
    TWITCH_API_BASE: "https://api.test",
    TWITCH_AUTH_BASE: "https://id.test",
    TWITCH_GQL_BASE: "https://gql.test",
    SCANNER_URL: "http://vps.test:8787",
    SCANNER_KEY: SKEY,
  };
  const scanner: Record<string, Record<string, unknown>> = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const reply = (data: unknown) => Response.json({ data });
    if (url.host === "upstream.test") return Response.json({ data: { ...match, metadata: { ...match.metadata, match_id: "0b6d5e1f-1a2b-4c3d-8e9f-0123456789a3" } } });
    if (url.host === "vps.test:8787") {
      if (url.pathname.startsWith("/rec/")) return new Response(url.pathname === `/rec/${REC}/index.m3u8` ? "#EXTM3U\n" : "nope", { status: url.pathname === `/rec/${REC}/index.m3u8` ? 200 : 404 });
      scanner[url.pathname] = await openedRequest(init, url.pathname);
      if (url.pathname === "/links/lookup") return sealedAnswer(init, { links: [] });
      if (url.pathname === "/match")
        return sealedAnswer(init, { status: "done", streams: [{ login: "c1zot", userId: "9", team: "Red", delaySec: 50, agent: "Chamber", vod: { id: `rec-${REC}`, url: `rec:${REC}`, offsetSec: 120 }, recording: { id: REC, startMs: start - 120_000, durationSec: 2400 } }] });
      return sealedAnswer(init, { saved: 1 });
    }
    if (url.host === "id.test") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.pathname === "/helix/users") return reply(url.searchParams.getAll("login").includes("c1zot") ? [{ id: "9", login: "c1zot", display_name: "c1zot" }] : []);
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    const res = await handleApi(new Request(`https://crosspov.test/api/match/eu/0b6d5e1f-1a2b-4c3d-8e9f-0123456789a3/streamers?me=me`), env);
    const body = (await res.json()) as { streamers: { puuid: string; vod: { url: string; offsetSec: number; durationSec: number; live: boolean }; verify: { verdict: string } }[]; suggested: unknown[] };
    assert.equal(body.streamers.length, 1);
    assert.equal(body.streamers[0].puuid, "hid");
    assert.deepEqual(
      { url: body.streamers[0].vod.url, offset: body.streamers[0].vod.offsetSec, length: body.streamers[0].vod.durationSec, live: body.streamers[0].vod.live },
      { url: `https://crosspov.test/api/rec/${REC}/index.m3u8`, offset: 120, length: 2400, live: false },
    );
    assert.equal(body.streamers[0].verify.verdict, "match");
    assert.deepEqual(body.suggested, []);

    const pl = await handleApi(new Request(`https://crosspov.test/api/rec/${REC}/index.m3u8`), env);
    assert.equal(pl.status, 200);
    assert.equal(await pl.text(), "#EXTM3U\n");
    assert.match(pl.headers.get("cache-control") ?? "", /immutable/);
    assert.equal((await handleApi(new Request(`https://crosspov.test/api/rec/${REC}/meta.json`), env)).status, 404, "only playlists and pieces");
    assert.equal((await handleApi(new Request(`https://crosspov.test/api/rec/not-an-id/index.m3u8`), env)).status, 404);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a live score is checked and passed on without ids", async () => {
  const { parseLive } = await import("../src/scanner.ts");
  const now = 1_797_500_000_000;
  assert.deepEqual(parseLive(String(now - 600_000), "61000a,152000e", now), {
    startedAt: now - 600_000,
    decided: [{ atMs: 61000, won: "ally" }, { atMs: 152000, won: "enemy" }],
  });
  assert.equal(parseLive(String(now - 600_000), "61000x", now), null);
  assert.equal(parseLive(String(now - 4 * 3600_000), "", now), null, "too old");
  assert.equal(parseLive("abc", "", now), null);
  const res = await handleApi(new Request(`https://crosspov.test/api/live?start=${Date.now() - 600_000}&d=61000a`), {} as never);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "off" }, "no scanner configured");
  assert.equal((await handleApi(new Request("https://crosspov.test/api/live?start=x"), {} as never)).status, 400);
});
