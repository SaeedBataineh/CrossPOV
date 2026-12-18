"""Which agent a streamer played, from the ability icons on their HUD.

The scoreboard tells the scanner a stream was in a match and on which team,
but not which of that team's five players it was. Every agent appears at
most once per team, so the agent on screen names the player. The bottom of
the HUD shows the four ability icons (C, Q, E, X) of the agent being played;
each frame is compared with the icons of the five agents on that team.

Icons come from valorant-api.com (a public list kept up to date when agents
are added) and are kept on disk, refreshed daily. Only moments when the
whole team is alive are read: a dead player spectates a teammate, whose
abilities the HUD then shows.
"""

from __future__ import annotations

import base64
import json
import os
import threading
import time
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageFilter

W, H = 1280, 720
ICON = 32  # templates are kept as 32x32 bit masks
# Ability slot centres at 1280x720 on a 16:9 game resolution: x from the
# middle of the screen, and y. A stretched resolution (4:3, 1568x1080...)
# shown 16:9 spreads them out sideways by the same factor.
SLOT_X = (-113, -38, 37, 112)
SLOT_Y = 669
STRETCHES = (1.0, 1.1, 1.2245, 1.3333)
SIZES = (26, 28, 30, 32)
SHIFTS = range(-4, 5, 2)
# HUD order C, Q, E, X as valorant-api names the slots.
SLOT_NAMES = ("Grenade", "Ability1", "Ability2", "Ultimate")

# A frame names an agent when its icons fit well and clearly better than any other candidate's.
MIN_SCORE = 0.55
MIN_MARGIN = 0.12
# Frames that must agree, and the share of decisive frames that must.
MIN_VOTES = 3
MIN_SHARE = 0.75
# Moments read: from this long after a round starts (buy phase over) until
# shortly before the team's first death that round.
AFTER_ROUND_START_MS = 40_000
BEFORE_DEATH_MS = 3_000
LATEST_IN_ROUND_MS = 75_000
MAX_MOMENTS = 10


def unpack(b64: str) -> np.ndarray:
    return np.unpackbits(np.frombuffer(base64.b64decode(b64), np.uint8))[: ICON * ICON].reshape(ICON, ICON).astype(np.float32)


def pack(alpha: Image.Image) -> str:
    """A 32x32 bit mask of an icon's opaque part, base64."""
    a = np.asarray(alpha.convert("L").resize((ICON, ICON), Image.BILINEAR)) >= 128
    return base64.b64encode(np.packbits(a.flatten()).tobytes()).decode()


# ---------- icons ----------

ICONS_URL = "https://valorant-api.com/v1/agents"
REFRESH_S = 24 * 3600
_lock = threading.Lock()
_cache: dict = {"at": 0.0, "icons": {}}


def fetch_icons(session=None) -> dict[str, list[str]]:
    """{agent name: [C, Q, E, X] packed masks} for every playable agent."""
    import io

    import requests

    s = session or requests.Session()
    agents = s.get(ICONS_URL, params={"isPlayableCharacter": "true"}, timeout=30).json()["data"]
    out: dict[str, list[str]] = {}
    for a in agents:
        by_slot = {ab.get("slot"): ab.get("displayIcon") for ab in a.get("abilities", [])}
        urls = [by_slot.get(n) for n in SLOT_NAMES]
        if not all(urls):
            continue
        masks = []
        for url in urls:
            r = s.get(url, timeout=30)
            r.raise_for_status()
            masks.append(pack(Image.open(io.BytesIO(r.content)).convert("RGBA").getchannel("A")))
        out[a["displayName"]] = masks
    return out


def icons(path: str | None = None) -> dict[str, list[np.ndarray]]:
    """Ability icon masks by agent name, from disk or valorant-api.com (refreshed daily). Empty if unavailable."""
    path = path or os.path.join(os.path.dirname(os.environ.get("CROSSPOV_DB", "readings.db")) or ".", "agent_icons.json")
    with _lock:
        if _cache["icons"] and time.time() - _cache["at"] < REFRESH_S:
            return _cache["icons"]
        packed: dict[str, list[str]] = {}
        try:
            if os.path.exists(path) and time.time() - os.path.getmtime(path) < REFRESH_S:
                packed = json.load(open(path))
        except (OSError, ValueError):
            packed = {}
        if not packed:
            try:
                packed = fetch_icons()
                with open(path + ".tmp", "w") as f:
                    json.dump(packed, f)
                os.replace(path + ".tmp", path)
            except Exception:
                try:
                    packed = json.load(open(path))  # stale beats nothing
                except (OSError, ValueError):
                    packed = {}
        _cache["icons"] = {k: [unpack(m) for m in v] for k, v in packed.items()}
        _cache["at"] = time.time() if packed else 0.0
        return _cache["icons"]


def key(name: str) -> str:
    return "".join(c for c in name.lower() if c.isalnum())


# ---------- reading a frame ----------


def _prepared(img: Image.Image) -> np.ndarray:
    """Brightness above the local background: bright icons and dimmed (used) ones both stand out."""
    g = img.convert("L")
    return np.asarray(g, np.float32) - np.asarray(g.filter(ImageFilter.BoxBlur(12)), np.float32)


def _ncc(a: np.ndarray, b: np.ndarray) -> float:
    a = a - a.mean()
    b = b - b.mean()
    d = float(np.sqrt((a * a).sum() * (b * b).sum()))
    return float((a * b).sum()) / d if d else 0.0


_resized: dict = {}


def _template(mask: np.ndarray, w: int, h: int) -> np.ndarray:
    k = (id(mask), w, h)
    t = _resized.get(k)
    if t is None:
        t = np.asarray(Image.fromarray((mask * 255).astype(np.uint8)).resize((w, h), Image.BILINEAR), np.float32)
        if len(_resized) > 20_000:
            _resized.clear()
        _resized[k] = t
    return t


def _slot_score(d: np.ndarray, mask: np.ndarray, cx: float, stretch: float) -> float:
    best = -1.0
    for size in SIZES:
        w = max(8, round(size * stretch))
        t = _template(mask, w, size)
        for dy in SHIFTS:
            for dx in SHIFTS:
                x0, y0 = round(cx - w / 2 + dx), round(SLOT_Y - size / 2 + dy)
                crop = d[y0:y0 + size, x0:x0 + w]
                if crop.shape == t.shape:
                    best = max(best, _ncc(crop, t))
    return best


def frame_scores(img: Image.Image, candidates: dict[str, list[np.ndarray]]) -> dict[str, float]:
    """How well each candidate agent's icons fit this frame (mean over the 4 slots), at the best-fitting stretch."""
    d = _prepared(img.convert("RGB").resize((W, H)))
    best: dict[str, float] = {}
    for stretch in STRETCHES:
        for name, masks in candidates.items():
            s = float(np.mean([_slot_score(d, m, W / 2 + x * stretch, stretch) for m, x in zip(masks, SLOT_X)]))
            best[name] = max(best.get(name, -1.0), s)
    return best


def frame_vote(scores: dict[str, float]) -> str | None:
    """The agent this frame shows, or None if it's unclear (HUD hidden, overlay, menu)."""
    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    if not ranked or ranked[0][1] < MIN_SCORE:
        return None
    if len(ranked) > 1 and ranked[0][1] - ranked[1][1] < MIN_MARGIN:
        return None
    return ranked[0][0]


# ---------- which moments, and the verdict ----------


@dataclass
class Lineup:
    agent: str
    deaths_ms: list[int]


def safe_moments(round_starts: list[int], team: list[Lineup], want: int = MAX_MOMENTS) -> list[int]:
    """Match times (ms) when every player on the team is alive, one per round, spread over the match."""
    deaths = sorted(t for p in team for t in p.deaths_ms)
    out = []
    starts = sorted(round_starts)
    for i, start in enumerate(starts):
        end = starts[i + 1] if i + 1 < len(starts) else start + LATEST_IN_ROUND_MS + 30_000
        lo = start + AFTER_ROUND_START_MS
        hi = min(end - 5_000, start + LATEST_IN_ROUND_MS)
        first = next((t for t in deaths if start <= t < end), None)
        if first is not None:
            hi = min(hi, first - BEFORE_DEATH_MS)
        if hi > lo:
            out.append((lo + hi) // 2)
    if len(out) > want:
        step = len(out) / want
        out = [out[int(i * step)] for i in range(want)]
    return out


def identify(grab, moments_s: list[float], candidates: dict[str, list[np.ndarray]]) -> tuple[str | None, dict]:
    """(agent shown in the VOD at these moments or None, details). `grab(seconds)` gives a frame or None."""
    from concurrent.futures import ThreadPoolExecutor

    if len(candidates) < 2:
        return None, {"reason": "need at least two candidates"}
    with ThreadPoolExecutor(max_workers=4) as pool:
        frames = list(pool.map(grab, moments_s))
    votes: dict[str, int] = {}
    decisive = 0
    for f in frames:
        if f is None:
            continue
        v = frame_vote(frame_scores(f, candidates))
        if v:
            decisive += 1
            votes[v] = votes.get(v, 0) + 1
    detail = {"frames": sum(f is not None for f in frames), "decisive": decisive, "votes": votes}
    if not votes:
        return None, detail
    agent, n = max(votes.items(), key=lambda kv: kv[1])
    if n >= MIN_VOTES and n >= MIN_SHARE * decisive:
        return agent, detail
    return None, detail


# The fallback when the timed moments don't settle it (their stream delay
# guessed wrong puts them in buy menus or deaths): frames all through the
# match. Some show a teammate (spectating after a death), so the streamer's
# own agent must clearly lead rather than nearly always win.
SWEEP_EVERY_S = 25
SWEEP_MAX = 48
SWEEP_MIN_VOTES = 5
SWEEP_MIN_SHARE = 0.6
SWEEP_LEAD = 2.0  # times the runner-up's votes


def sweep_moments(from_s: float, length_s: float, every_s: float = SWEEP_EVERY_S, most: int = SWEEP_MAX) -> list[float]:
    """Evenly spread times from `from_s` over `length_s` seconds."""
    n = max(1, min(most, int(length_s // every_s)))
    step = length_s / n
    return [from_s + step * (i + 0.5) for i in range(n)]


def sweep_verdict(votes: dict[str, int]) -> str | None:
    """The agent of a sweep's votes, if it clearly leads."""
    ranked = sorted(votes.values(), reverse=True)
    if not ranked:
        return None
    agent = max(votes, key=votes.get)
    top, second, total = ranked[0], (ranked[1] if len(ranked) > 1 else 0), sum(ranked)
    if top >= SWEEP_MIN_VOTES and top >= SWEEP_MIN_SHARE * total and top >= SWEEP_LEAD * second:
        return agent
    return None


def identify_sweep(grab, moments_s: list[float], candidates: dict[str, list[np.ndarray]]) -> tuple[str | None, dict]:
    """Like identify, over a whole-match sweep (spectated teammates allowed for)."""
    from concurrent.futures import ThreadPoolExecutor

    if len(candidates) < 2:
        return None, {"reason": "need at least two candidates"}
    with ThreadPoolExecutor(max_workers=6) as pool:
        frames = list(pool.map(grab, moments_s))
    votes: dict[str, int] = {}
    for f in frames:
        v = frame_vote(frame_scores(f, candidates)) if f is not None else None
        if v:
            votes[v] = votes.get(v, 0) + 1
    detail = {"sweep": True, "frames": sum(f is not None for f in frames), "votes": votes}
    return sweep_verdict(votes), detail


def team_candidates(all_icons: dict[str, list[np.ndarray]], team: list[Lineup]) -> dict[str, list[np.ndarray]]:
    """Icons of the team's agents, by the match's agent names. Empty if any is unknown or repeated."""
    by_key = {key(n): m for n, m in all_icons.items()}
    keys = [key(p.agent) for p in team]
    if len(set(keys)) != len(keys) or not all(k in by_key for k in keys):
        return {}
    return {p.agent: by_key[key(p.agent)] for p in team}
