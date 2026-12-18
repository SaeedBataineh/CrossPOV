"""Small HTTP service on the VPS that the CrossPOV server asks:
"which live streams were in this match?"

POST /match   body: {"id", "startedAt" (ms), "lengthMs", "teams": [a, b],
                     "rounds": [{"startMs", "winner"}]}
              -> {"status": "pending"} while it checks, then
                 {"status": "done", "streams": [{login, userId, team, delaySec, vod...}]}
POST /verify  body: the match as for /match (with "events": rounds that ended
              by elimination, [{"decidedMs", "round"}]) plus {"login", "team",
              "mode"}. mode "check" (a channel the user linked by hand): was this
              stream in this match? mode "shift" (found by name): only measure it.
              -> {"status": "pending"} while it reads their VOD, then
                 {"status": "done", "verdict": "match" | "otherTeam" | "different" | "unknown",
                  "shiftSec"?: how much later than the match clock things happen in their VOD}
POST /links/lookup  {"puuids": [...]} -> {"links": [{puuid, login, userId, kind, source}]}:
              known Twitch channels of these players (mains and smurfs).
POST /links/save    {"links": [{puuid, login, userId, kind, source}]}: saves
              links the server has checked. Kept permanently.
POST /links/forget  {"links": [{puuid, login, proven?}]} -> {"removed": n}: drops links
              saved only from a name match, once that channel was seen
              streaming another game during the player's match; with
              "proven" (their VOD showed other scores), any but submitted ones.
POST /live    {"startedAt" (ms), "decided": [{"atMs", "won": "ally"|"enemy"}]}:
              a CrossPOV user's match score so far (from their game, no ids).
              Streams whose readings fit it cleanly and that save no VOD are
              recorded from now on -> {"status": "queued" | "early" | "busy"}
GET  /health  -> reading counts (also signed)

Requests must be signed: header X-CrossPOV-Time (unix seconds) and
X-CrossPOV-Signature = hex HMAC-SHA256(key, "<time>.<method> <path>.<body>").
Old, wrong or already-used signatures get 401. Only the CrossPOV server knows the key.

This runs over plain HTTP, so bodies are sealed both ways (header
X-CrossPOV-Enc: 1): AES-256-GCM with HMAC-SHA256(key, "crosspov-scanner-
encryption-v1"), sent as base64(nonce || ciphertext+tag). A request body is
tied to "req.<time>.<method> <path>", the answer to "res.<time>.<signature>"
of its request, so neither can be read, changed or reused elsewhere. The
signature covers the sealed body.

Env: SCANNER_KEY, TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, CROSSPOV_DB,
     SCANNER_PORT (default 8787)
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "scoreboard_poc"))

import recorder  # noqa: E402
import requests  # noqa: E402
from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: E402

from matcher import MAX_DELAY_MS, PREVIEW_AGE_MS, Reading, Round, match_streams  # noqa: E402
from store import Store  # noqa: E402

MAX_BODY = 128 * 1024
# Jobs queued or running at once; more answer "busy" (the server asks again later).
MAX_JOBS = 24
MAX_SKEW_S = 300
MAX_CANDIDATES = 6
# A candidate whose channel saves no VOD can't be confirmed from one, so its
# preview readings alone must be clean: this many agreeing, none against.
NO_VOD_MIN_AGREE = 4
NO_VOD_MIN_DISTINCT = 2


def strong_without_vod(c) -> bool:
    return c.agree >= NO_VOD_MIN_AGREE and c.distinct >= NO_VOD_MIN_DISTINCT and c.disagree == 0
RESULT_TTL_S = 6 * 3600
# A match's last previews are taken up to PREVIEW_AGE_MS + MAX_DELAY_MS after
# it ends, and a sweep takes a few minutes to store them. Looking earlier
# misses the last rounds' readings (and caches that thin answer for hours),
# so the job waits until they're in.
READINGS_SETTLE_MS = 3 * 60_000


def readings_ready_at(start: int, length: int) -> int:
    """Epoch ms after which every reading of this match is stored."""
    return start + length + PREVIEW_AGE_MS + MAX_DELAY_MS + READINGS_SETTLE_MS


def signature(key: bytes, ts: str, method: str, path: str, body: bytes) -> str:
    return hmac.new(key, f"{ts}.{method} {path}.".encode() + body, hashlib.sha256).hexdigest()


def seal_key(key: bytes) -> bytes:
    return hmac.new(key, b"crosspov-scanner-encryption-v1", hashlib.sha256).digest()


def seal(key: bytes, plain: bytes, aad: str) -> bytes:
    nonce = os.urandom(12)
    return base64.b64encode(nonce + AESGCM(seal_key(key)).encrypt(nonce, plain, aad.encode()))


def unseal(key: bytes, blob: bytes, aad: str) -> bytes:
    raw = base64.b64decode(blob.strip(), validate=True)
    return AESGCM(seal_key(key)).decrypt(raw[:12], raw[12:], aad.encode())


def request_aad(ts: str, method: str, path: str) -> str:
    return f"req.{ts}.{method} {path}"


def answer_aad(ts: str, sig: str) -> str:
    return f"res.{ts}.{sig}"


class Seen:
    """Signatures already used, kept as long as they'd still pass the time check."""

    def __init__(self):
        self.until: dict[str, float] = {}
        self.lock = threading.Lock()

    def first_time(self, sig: str, now: float | None = None) -> bool:
        now = now or time.time()
        with self.lock:
            if len(self.until) > 1000:
                self.until = {k: t for k, t in self.until.items() if t >= now}
            if self.until.get(sig, 0) >= now:
                return False
            self.until[sig] = now + 2 * MAX_SKEW_S
            return True


def check_signature(key: bytes, headers, method: str, path: str, body: bytes, now: float | None = None) -> bool:
    ts = headers.get("X-CrossPOV-Time", "")
    sig = headers.get("X-CrossPOV-Signature", "")
    if not ts.isdigit() or abs((now or time.time()) - int(ts)) > MAX_SKEW_S:
        return False
    return hmac.compare_digest(signature(key, ts, method, path, body), sig)


def parse_events(body: dict) -> list[tuple[int, int]]:
    """(match ms, round position) of rounds that ended by elimination."""
    return [(int(e["decidedMs"]), int(e["round"])) for e in (body.get("events") or [])[:40]]


def parse_lineup(body: dict) -> dict[str, list]:
    """{team: [Lineup(agent, deaths)]}: each player's agent and when they died (no names or ids)."""
    from agents import Lineup

    out: dict[str, list] = {}
    for p in (body.get("lineup") or [])[:12]:
        team, agent = str(p.get("team", ""))[:32], str(p.get("agent", ""))[:32]
        if team and agent:
            out.setdefault(team, []).append(Lineup(agent, [int(t) for t in (p.get("deathsMs") or [])[:40]]))
    return out


# Live score from a CrossPOV user's game (no ids): a stream that fits it this
# well is recorded from now on, unless it saves VODs anyway.
LIVE_MIN_DECIDED = 3
LIVE_MIN_AGREE = 3
LIVE_MIN_DISTINCT = 2
LIVE_MAX_ADDS = 3
LIVE_MAX_AGE_MS = 3 * 3600_000
LIVE_TEAMS = ("ally", "enemy")


def parse_live(body: dict, now_ms: int) -> tuple[int, list[Round]]:
    """(match start, rounds so far) from {"startedAt", "decided": [{"atMs", "won": "ally"|"enemy"}]}.

    Only when each round was decided is known (the score changed), so a
    round is taken to start when the one before it was decided."""
    start = int(body["startedAt"])
    decided = sorted((int(d["atMs"]), str(d["won"])) for d in (body.get("decided") or [])[:40])
    if not (now_ms - LIVE_MAX_AGE_MS < start <= now_ms) or any(w not in LIVE_TEAMS or not 0 < at < LIVE_MAX_AGE_MS for at, w in decided):
        raise ValueError("bad live score")
    rounds, begins = [], 0
    for at, won in decided:
        rounds.append(Round(begins, won))
        begins = at
    rounds.append(Round(begins, None))  # the round being played now
    return start, rounds


def parse_match(body: dict) -> tuple[str, int, int, tuple[str, str], list[Round]]:
    mid = str(body["id"])[:64]
    start = int(body["startedAt"])
    length = int(body["lengthMs"])
    teams = tuple(str(t)[:32] for t in body["teams"][:2])
    rounds = [Round(int(r["startMs"]), (str(r["winner"]) if r.get("winner") else None)) for r in body["rounds"][:40]]
    if len(teams) != 2 or length <= 0 or length > 4 * 3600_000:
        raise ValueError("bad match")
    return mid, start, length, teams, rounds  # type: ignore[return-value]


class Matcher:
    """Finds and confirms streams for a match, one background job per match id."""

    def __init__(self, store: Store, verify_stream, examine=None, saves_vod=None):
        self.store = store
        # (user_id, match start) -> True if their stream of it is being saved as a VOD.
        self.saves_vod = saves_vod
        self.live_seen: dict[str, float] = {}  # login -> when a live score last added them
        # (login, user_id, start, rounds, teams, team, events, lineup) -> dict | None;
        # with the team's lineup it also says which agent they played ("agent").
        self.verify_stream = verify_stream
        self.examine = examine  # (login, start, rounds, teams, team) -> {"verdict", ...}
        self.results: dict[str, tuple[float, dict]] = {}
        self.lock = threading.Lock()
        self.jobs = 0  # queued or running
        # Each job reads frames in parallel itself; a few jobs at once keeps streamers from queueing.
        self.pool = ThreadPoolExecutor(max_workers=4)

    def request(self, match: dict, now_ms: int | None = None) -> dict:
        mid, start, length, teams, rounds = parse_match(match)
        events = parse_events(match)
        lineup = parse_lineup(match)
        if (now_ms if now_ms is not None else int(time.time() * 1000)) < readings_ready_at(start, length):
            return {"status": "pending"}  # not stored: the job starts once the readings are in
        with self.lock:
            now = time.time()
            self.results = {k: v for k, v in self.results.items() if now - v[0] < RESULT_TTL_S}
            if mid in self.results:
                return self.results[mid][1]
            if self.jobs >= MAX_JOBS:
                return {"status": "busy"}
            self.results[mid] = (now, {"status": "pending"})
            self.jobs += 1
        self.pool.submit(self._counted, self._run, mid, start, length, teams, rounds, events, lineup)
        return {"status": "pending"}

    def live(self, body: dict, now_ms: int | None = None) -> dict:
        """A live match's score so far: queues a look for streams showing it."""
        now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
        start, rounds = parse_live(body, now_ms)
        if len(rounds) - 1 < LIVE_MIN_DECIDED:
            return {"status": "early"}
        with self.lock:
            if self.jobs >= MAX_JOBS:
                return {"status": "busy"}
            self.jobs += 1
        self.pool.submit(self._counted, self._run_live, start, now_ms, rounds)
        return {"status": "queued"}

    def _run_live(self, start, now_ms, rounds):
        try:
            for login in self.live_streams(start, now_ms, rounds):
                print(f"{time.strftime('%H:%M:%S')} live score: recording {login}", flush=True)
        except Exception as e:
            print(f"live score failed: {e}", flush=True)

    def live_streams(self, start: int, now_ms: int, rounds: list[Round]) -> list[str]:
        """Streams whose readings fit a live match cleanly, put on the watch list (the recorder starts them)."""
        rows = self.store.between(start - 60_000, now_ms)
        readings = [Reading(r[0], r[2], r[4], r[5], r[3]) for r in rows]
        user_ids = {r[0]: r[1] for r in rows}
        hits = [h for h in match_streams(readings, start, now_ms - start, rounds, LIVE_TEAMS)
                if h.disagree == 0 and h.agree >= LIVE_MIN_AGREE and h.distinct >= LIVE_MIN_DISTINCT]
        added = []
        now = time.time()
        for h in hits[:LIVE_MAX_ADDS]:
            uid = user_ids.get(h.login, "")
            if not uid or now - self.live_seen.get(h.login, 0) < 1800:
                continue
            self.live_seen[h.login] = now
            if self.saves_vod is not None and self.saves_vod(uid, start) is not False:
                continue  # their VOD will have it (or Twitch couldn't say: don't record on a guess)
            if self.store.watch_add(h.login, uid):
                added.append(h.login)
        return added

    def _counted(self, job, *args):
        try:
            job(*args)
        finally:
            with self.lock:
                self.jobs -= 1

    def verify_request(self, body: dict) -> dict:
        """Is `login`'s stream this match (mode "check"), and how far is it shifted? Answered in the background like /match."""
        mid, start, length, teams, rounds = parse_match(body)
        events = parse_events(body)
        login = str(body.get("login", "")).lower()
        team = str(body.get("team", ""))
        mode = "shift" if body.get("mode") == "shift" else "check"
        if not (3 <= len(login) <= 25 and login.replace("_", "").isalnum()) or team not in teams:
            raise ValueError("bad login or team")
        if self.examine is None:
            return {"status": "done", "verdict": "unknown", "reason": "no VOD reader"}
        key = f"verify:{mode}:{mid}:{login}:{team}"
        with self.lock:
            now = time.time()
            if key in self.results:
                return self.results[key][1]
            if self.jobs >= MAX_JOBS:
                return {"status": "busy"}
            self.results[key] = (now, {"status": "pending"})
            self.jobs += 1
        self.pool.submit(self._counted, self._run_verify, key, login, start, rounds, teams, team, events, mode)
        return {"status": "pending"}

    def _run_verify(self, key, login, start, rounds, teams, team, events, mode):
        try:
            result = {"status": "done", **self.examine(login, start, rounds, teams, team, events, mode)}
        except Exception as e:  # unknown, never a wrong "no"
            result = {"status": "done", "verdict": "unknown", "reason": str(e)[:200]}
        with self.lock:
            self.results[key] = (time.time(), result)

    def _run(self, mid, start, length, teams, rounds, events=(), lineup=None):
        try:
            rows = self.store.between(start - 60_000, start + length + PREVIEW_AGE_MS + MAX_DELAY_MS)
            readings = [Reading(r[0], r[2], r[4], r[5], r[3]) for r in rows]
            user_ids = {r[0]: r[1] for r in rows}
            candidates = match_streams(readings, start, length, rounds, teams)[:MAX_CANDIDATES]
            streams = []
            for c in candidates:
                found = self.verify_stream(c.login, user_ids.get(c.login, ""), start, rounds, teams, c.team, events, (lineup or {}).get(c.team))
                # Live without a saved VOD: nothing to clip, but the user hears
                # they were there instead of nothing (only on clean readings).
                if found and (not found.get("noVod") or strong_without_vod(c)):
                    streams.append(found)
                    if found.get("noVod") or found.get("recording"):
                        # Record them from now on, so the next match against them can be clipped.
                        self.store.watch_add(found["login"], found.get("userId", ""))
            result = {"status": "done", "streams": streams, "candidates": len(candidates)}
        except Exception as e:  # keep the service up; the server just gets no matches
            result = {"status": "done", "streams": [], "error": str(e)[:200]}
        with self.lock:
            self.results[mid] = (time.time(), result)


def twitch_vod_checker(client_id: str, secret: str, ytdlp: str):
    """verify_stream for real: find the streamer's VOD that covers the match and read it."""
    from poc import token
    from verify import VodFrames, ffmpeg_path, measure_shift, playlist_url, read_band, verify

    ffmpeg = ffmpeg_path()
    session = requests.Session()
    state = {"token_at": 0.0}

    def auth():
        if time.time() - state["token_at"] > 12 * 3600:
            session.headers.update({"Client-Id": client_id, "Authorization": f"Bearer {token(client_id, secret)}"})
            state["token_at"] = time.time()

    def vod_for(user_id, start):
        """(VOD info, seconds into it where the match starts), or None."""
        r = session.get("https://api.twitch.tv/helix/videos", params={"user_id": user_id, "type": "archive", "first": 10}, timeout=20)
        if not r.ok:
            return False  # couldn't ask: not the same as "no VOD"
        for v in r.json().get("data", []):
            offset = (start - _iso_ms(v["created_at"])) / 1000
            if 0 <= offset <= _duration_s(v["duration"]):
                return v, offset
        return None

    def check(login, user_id, start, rounds, teams, team, events=(), lineup=None):
        auth()
        found = vod_for(user_id, start)
        recording = None
        if found is None:
            # No VOD: our own recording of their stream, if they were on the watch list.
            starts = [r.start_ms for r in rounds if r.start_ms is not None]
            end = start + (max(starts) if starts else 0) + 180_000
            recording = recorder.freeze(login, start, end)
            if not recording:
                return {"login": login, "userId": user_id, "displayName": login, "team": team, "noVod": True}
            offset = (start - recording["startMs"]) / 1000
            playlist = f"http://127.0.0.1:{os.environ.get('SCANNER_PORT', '8787')}/rec/{recording['id']}/index.m3u8"
            v = {"id": f"rec-{recording['id']}", "url": f"rec:{recording['id']}"}
        elif not found:
            return None
        else:
            v, offset = found
            playlist = playlist_url(v["url"], ytdlp)
        if not playlist:
            return None
        frames = VodFrames(playlist, ffmpeg)  # shared by both steps: chunks already read are free
        fast = {"grab": frames.grab, "read": read_band}
        verdict = verify(playlist, offset, rounds, teams, team, ffmpeg, **fast)
        if not verdict.ok:
            return None
        shift = measure_shift(playlist, offset, rounds, teams, team, list(events), ffmpeg, **fast) if events else None
        agent = None
        if lineup:
            agent = which_agent(playlist, offset, shift if shift is not None else verdict.delay_s or 0, rounds, lineup, ffmpeg)
        return {
            "login": login,
            "userId": user_id,
            "displayName": v.get("user_name") or login,
            "team": team,
            "delaySec": shift if shift is not None else verdict.delay_s,
            "vod": {"id": v["id"], "url": v["url"], "offsetSec": round(offset)},
            "checked": verdict.checked,
            **({"agent": agent} if agent else {}),
            **({"recording": recording} if recording else {}),
        }

    def examine(login, start, rounds, teams, team, events=(), mode="check"):
        """A channel linked by hand ("check"): does their VOD show this match? Always: how shifted is it?"""
        auth()
        r = session.get("https://api.twitch.tv/helix/users", params={"login": login}, timeout=20)
        users = r.json().get("data", []) if r.ok else []
        if not users:
            return {"verdict": "unknown", "reason": "channel not found"}
        found = vod_for(users[0]["id"], start)
        if not found:
            return {"verdict": "unknown", "reason": "no VOD covering the match"}
        v, offset = found
        playlist = playlist_url(v["url"], ytdlp)
        if not playlist:
            return {"verdict": "unknown", "reason": "VOD not readable"}
        frames = VodFrames(playlist, ffmpeg)
        fast = {"grab": frames.grab, "read": read_band}
        result = {"verdict": "unknown"} if mode == "shift" else judge(lambda side: verify(playlist, offset, rounds, teams, side, ffmpeg, **fast), teams, team)
        if result["verdict"] in ("match", "otherTeam", "unknown") and events:
            side = team if result["verdict"] != "otherTeam" else (teams[1] if team == teams[0] else teams[0])
            shift = measure_shift(playlist, offset, rounds, teams, side, list(events), ffmpeg, **fast)
            if shift is not None:
                result["shiftSec"] = shift
                if mode == "shift":
                    result["verdict"] = "match"  # the score changed exactly when this match's rounds ended
        return result

    def saves_vod(user_id, start):
        """True if a VOD of theirs covers `start` (a live one grows as they stream), False if none, None if unknown."""
        auth()
        found = vod_for(user_id, start)
        return None if found is False else bool(found)

    return check, examine, saves_vod


def which_agent(playlist, offset, shift, rounds, lineup, ffmpeg, grab=None) -> str | None:
    """The agent this VOD's streamer played, from their HUD's ability icons, or None if unclear."""
    import agents
    from verify import frame_at

    try:
        candidates = agents.team_candidates(agents.icons(), lineup)
        if not candidates:
            return None
        starts = [r.start_ms for r in rounds if r.start_ms is not None]
        grab = grab or (lambda t: frame_at(playlist, t, ffmpeg))
        moments = [offset + ms / 1000 + shift for ms in agents.safe_moments(starts, lineup)]
        agent, detail = agents.identify(grab, moments, candidates)
        print(f"which agent: {agent} {detail}", flush=True)
        if agent is None and starts:
            # The shift may be off (a stream delay that wasn't measured): look all through the match instead.
            length_s = (max(starts) - min(starts)) / 1000 + 100
            agent, detail = agents.identify_sweep(grab, agents.sweep_moments(offset + min(starts) / 1000 + shift, length_s), candidates)
            print(f"which agent (sweep): {agent} {detail}", flush=True)
        return agent
    except Exception as e:  # never blocks the find itself
        print(f"which agent failed: {e}", flush=True)
        return None


def judge(run, teams, team) -> dict:
    """Verdict on a linked channel from VOD checks (`run(side)` -> verify.Verdict).

    "match": their scoreboard showed this match from `team`'s side.
    "otherTeam": it did, but from the other side (the wrong player was picked).
    "different": the scoreboard was readable and mostly showed other scores.
    "unknown": too little of it could be read to tell (hidden HUD, overlays)."""
    other = teams[1] if team == teams[0] else teams[0]
    mine = run(team)
    if mine.ok:
        return {"verdict": "match", "delaySec": mine.delay_s, "checked": mine.checked, "agreed": mine.agreed}
    if mine.checked < 3:
        return {"verdict": "unknown", "checked": mine.checked, "agreed": mine.agreed, "reason": "scoreboard mostly hidden"}
    theirs = run(other)
    if theirs.ok:
        return {"verdict": "otherTeam", "delaySec": theirs.delay_s, "checked": theirs.checked, "agreed": theirs.agreed}
    # Even at the delay that fits best, two readable moments showed other
    # scores: another game (a misread is ~2%, two almost never), however many
    # early scores it shared with this one.
    if mine.agreed * 2 < mine.checked or mine.checked - mine.agreed >= 2:
        return {"verdict": "different", "checked": mine.checked, "agreed": mine.agreed}
    return {"verdict": "unknown", "checked": mine.checked, "agreed": mine.agreed, "reason": "only some scores matched"}



def _iso_ms(s: str) -> int:
    from datetime import datetime

    return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)


def _duration_s(d: str) -> int:
    """Twitch's '1h2m3s' format."""
    total, num = 0, ""
    for ch in d:
        if ch.isdigit():
            num += ch
        else:
            total += int(num or 0) * {"h": 3600, "m": 60, "s": 1}.get(ch, 0)
            num = ""
    return total


def make_handler(key: bytes, matcher: Matcher, store: Store):
    seen = Seen()

    class Handler(BaseHTTPRequestHandler):
        server_version = "crosspov-scanner"
        timeout = 20  # a client that stops sending mid-request is dropped
        answer_to: str | None = None  # what a signed request's answer is sealed to

        def _send(self, code: int, body: dict):
            data = json.dumps(body).encode()
            sealed = self.answer_to is not None
            if sealed:
                data = seal(key, data, self.answer_to)
            self.send_response(code)
            self.send_header("Content-Type", "text/plain" if sealed else "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authed(self, body: bytes) -> bool:
            sig = self.headers.get("X-CrossPOV-Signature", "")
            ok = (
                self.headers.get("X-CrossPOV-Enc") == "1"
                and check_signature(key, self.headers, self.command, self.path, body)
                # A GET has no sealed body (no nonce), so two health checks in
                # the same second look alike; it only reads counts.
                and (self.command == "GET" or seen.first_time(sig))
            )
            if ok:
                self.answer_to = answer_aad(self.headers.get("X-CrossPOV-Time", ""), sig)
                return True
            self._send(401, {"error": "unauthorized"})
            return False

        def do_GET(self):
            # A match's recording copy: public stream content behind an unguessable id,
            # fetched by the CrossPOV server for the app. No signature.
            parts = self.path.split("/")
            if len(parts) == 4 and parts[1] == "rec":
                path = recorder.served_file(parts[2], parts[3])
                if not path:
                    return self._send(404, {"error": "not found"})
                data = open(path, "rb").read()
                self.send_response(200)
                self.send_header("Content-Type", "application/vnd.apple.mpegurl" if path.endswith(".m3u8") else "video/mp2t")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            if not self._authed(b""):
                return
            if self.path == "/health":
                return self._send(200, {"ok": True, "jobs": matcher.jobs, **store.stats()})
            self._send(404, {"error": "not found"})

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                return self._send(413, {"error": "too big"})
            body = self.rfile.read(length)
            if not self._authed(body):
                return
            if self.path not in ("/match", "/verify", "/links/lookup", "/links/save", "/links/forget", "/watch/add", "/live"):
                return self._send(404, {"error": "not found"})
            try:
                data = json.loads(unseal(key, body, request_aad(self.headers["X-CrossPOV-Time"], "POST", self.path)))
                if self.path == "/links/lookup":
                    return self._send(200, {"links": store.links_for(list(data.get("puuids") or []))})
                if self.path == "/links/save":
                    return self._send(200, {"saved": store.save_links(list(data.get("links") or []))})
                if self.path == "/watch/add":
                    added = [w for w in list(data.get("channels") or [])[:20] if store.watch_add(str(w.get("login", "")), str(w.get("userId", "")))]
                    return self._send(200, {"watched": len(added)})
                if self.path == "/live":
                    return self._send(200, matcher.live(data))
                if self.path == "/links/forget":
                    return self._send(200, {"removed": store.forget_links(list(data.get("links") or []))})
                self._send(200, matcher.request(data) if self.path == "/match" else matcher.verify_request(data))
            except (ValueError, KeyError, TypeError, AttributeError) as e:
                self._send(400, {"error": f"bad request: {e}"[:200]})
            except Exception:  # e.g. a body that doesn't unseal (cryptography's InvalidTag)
                self._send(400, {"error": "bad request"})

        def log_message(self, fmt, *args):  # one short line per request
            print(f"{time.strftime('%H:%M:%S')} {self.command} {self.path} {args[1] if len(args) > 1 else ''}", flush=True)

    return Handler


def main() -> int:
    key = os.environ["SCANNER_KEY"].encode()
    if len(key) < 32:
        sys.exit("SCANNER_KEY must be at least 32 characters")
    store = Store(os.environ.get("CROSSPOV_DB", os.path.join(HERE, "readings.db")))
    ytdlp = os.environ.get("YTDLP", os.path.join(os.path.dirname(sys.executable), "yt-dlp"))
    checker, examine, saves_vod = twitch_vod_checker(os.environ["TWITCH_CLIENT_ID"], os.environ["TWITCH_CLIENT_SECRET"], ytdlp)
    matcher = Matcher(store, checker, examine, saves_vod)
    server = ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("SCANNER_PORT", "8787"))), make_handler(key, matcher, store))
    print(f"listening on {server.server_address}", flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
