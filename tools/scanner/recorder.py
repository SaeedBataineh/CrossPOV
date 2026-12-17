"""Runs forever on the VPS: records streamers who don't save VODs.

A streamer with past broadcasts turned off leaves nothing to clip once a
match is over. Channels like that, once seen in a CrossPOV user's match (the
"watch list"), are recorded here while they're live in VALORANT: the last
few hours only, in 6-second pieces, copied as Twitch sends them (no
re-encoding). After a match, `freeze` copies the pieces covering it into a
folder of its own with a VOD-style playlist, which the scanner then checks
and lines up exactly like a Twitch VOD, and which the app downloads clips
from (through the CrossPOV server).

Env: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, CROSSPOV_DB, CROSSPOV_REC (default
"rec" next to the database), YTDLP
"""

from __future__ import annotations

import csv
import json
import math
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

KEEP_S = 3 * 3600  # live pieces kept this long
FROZEN_KEEP_S = 48 * 3600  # a match's copy, for the app to download from
SEGMENT_S = 6
MAX_RECORDINGS = 8  # streams recorded at once
MIN_FREE_BYTES = 8 * 1024**3  # no new recording below this much free disk
TICK_S = 60
# Before the match start and after its end, kept in a match's copy.
FREEZE_BEFORE_S = 120
FREEZE_AFTER_S = 300
# Pieces further apart than this aren't one recording (the stream dropped).
MAX_GAP_S = 4
# A recording that began mid-match is kept when it has at least this much of it.
MIN_PART_S = 3 * 60
SEG_RE = re.compile(r"^seg_(\d{9,11})\.ts$")
ID_RE = re.compile(r"^[0-9a-f]{32}$")


def rec_root() -> str:
    return os.environ.get("CROSSPOV_REC") or os.path.join(os.path.dirname(os.path.abspath(os.environ.get("CROSSPOV_DB", "readings.db"))), "rec")


def live_dir(login: str, root: str | None = None) -> str:
    return os.path.join(root or rec_root(), "live", login.lower())


def frozen_dir(rec_id: str, root: str | None = None) -> str:
    return os.path.join(root or rec_root(), "frozen", rec_id)


# ---------- pieces ----------


@dataclass
class Piece:
    path: str
    start_s: float  # epoch seconds (when it began arriving)
    duration_s: float


def pieces(login: str, root: str | None = None) -> list[Piece]:
    """A channel's recorded pieces, oldest first, with exact lengths from the segment lists."""
    d = live_dir(login, root)
    if not os.path.isdir(d):
        return []
    lengths: dict[str, float] = {}
    for name in os.listdir(d):
        if name.startswith("list_") and name.endswith(".csv"):
            try:
                with open(os.path.join(d, name), newline="") as f:
                    for row in csv.reader(f):
                        if len(row) >= 3:
                            lengths[os.path.basename(row[0])] = max(0.0, float(row[2]) - float(row[1]))
            except (OSError, ValueError):
                continue
    out = []
    for name in os.listdir(d):
        m = SEG_RE.match(name)
        if m and name in lengths and lengths[name] > 0:  # listed = finished writing
            out.append(Piece(os.path.join(d, name), float(m.group(1)), lengths[name]))
    out.sort(key=lambda p: p.start_s)
    return out


def covering_run(ps: list[Piece], from_s: float, to_s: float) -> list[Piece]:
    """The unbroken run of pieces around `from_s`, trimmed to [from_s, to_s];
    if none started by then, the run that covers most of [from_s, to_s]."""
    runs: list[list[Piece]] = []
    for p in ps:
        if runs and p.start_s - (runs[-1][-1].start_s + runs[-1][-1].duration_s) <= MAX_GAP_S:
            runs[-1].append(p)
        else:
            runs.append([p])
    def trimmed(run):
        return [p for p in run if p.start_s + p.duration_s >= from_s - FREEZE_BEFORE_S and p.start_s <= to_s + FREEZE_AFTER_S]

    for run in runs:
        if run[0].start_s <= from_s + 60 and run[-1].start_s + run[-1].duration_s >= from_s:
            return trimmed(run)
    # Started during the match (found live from its score): the longest part
    # of the match that was recorded. Rounds before it just have no clips.
    best, best_s = [], 0.0
    for run in runs:
        overlap = min(run[-1].start_s + run[-1].duration_s, to_s) - max(run[0].start_s, from_s)
        if overlap >= MIN_PART_S and overlap > best_s:
            best, best_s = trimmed(run), overlap
    return best


def playlist(names_and_lengths: list[tuple[str, float]]) -> str:
    top = max((d for _, d in names_and_lengths), default=SEGMENT_S)
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", f"#EXT-X-TARGETDURATION:{math.ceil(top)}", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-MEDIA-SEQUENCE:0"]
    for name, d in names_and_lengths:
        lines += [f"#EXTINF:{d:.3f},", name]
    lines.append("#EXT-X-ENDLIST")
    return "\n".join(lines) + "\n"


def freeze(login: str, from_ms: int, to_ms: int, root: str | None = None) -> dict | None:
    """Copies the pieces covering [from_ms, to_ms] of a channel into a folder of
    their own with a VOD playlist. {"id", "startMs", "durationSec"}, or None if
    nothing (or only a few minutes) of that time was recorded. A recording
    that began mid-match starts after `from_ms`: its offset is negative."""
    run = covering_run(pieces(login, root), from_ms / 1000, to_ms / 1000)
    if not run:
        return None
    rec_id = secrets.token_hex(16)
    d = frozen_dir(rec_id, root)
    os.makedirs(d, exist_ok=True)
    listed = []
    for p in run:
        name = os.path.basename(p.path)
        try:
            os.link(p.path, os.path.join(d, name))  # no copy: same disk
        except OSError:
            shutil.copyfile(p.path, os.path.join(d, name))
        listed.append((name, p.duration_s))
    with open(os.path.join(d, "index.m3u8"), "w") as f:
        f.write(playlist(listed))
    meta = {"id": rec_id, "login": login.lower(), "startMs": int(run[0].start_s * 1000), "durationSec": round(sum(x for _, x in listed), 1)}
    with open(os.path.join(d, "meta.json"), "w") as f:
        json.dump(meta, f)
    return {k: meta[k] for k in ("id", "startMs", "durationSec")}


def served_file(rec_id: str, name: str, root: str | None = None) -> str | None:
    """The path of a frozen recording's playlist or piece, or None for anything else."""
    if not ID_RE.match(rec_id) or not (name == "index.m3u8" or SEG_RE.match(name)):
        return None
    path = os.path.join(frozen_dir(rec_id, root), name)
    return path if os.path.isfile(path) else None


def prune(root: str | None = None, now: float | None = None) -> int:
    """Deletes live pieces older than KEEP_S and match copies older than FROZEN_KEEP_S."""
    root = root or rec_root()
    now = now or time.time()
    gone = 0
    live = os.path.join(root, "live")
    for login in os.listdir(live) if os.path.isdir(live) else []:
        d = os.path.join(live, login)
        for name in os.listdir(d):
            m = SEG_RE.match(name)
            path = os.path.join(d, name)
            if m and now - int(m.group(1)) > KEEP_S:
                os.remove(path)
                gone += 1
            elif name.startswith("list_") and now - os.path.getmtime(path) > KEEP_S:
                os.remove(path)
    frozen = os.path.join(root, "frozen")
    for rec_id in os.listdir(frozen) if os.path.isdir(frozen) else []:
        d = os.path.join(frozen, rec_id)
        if now - os.path.getmtime(d) > FROZEN_KEEP_S:
            shutil.rmtree(d, ignore_errors=True)
            gone += 1
    return gone


# ---------- recording ----------


class Recorder:
    def __init__(self, store, client_id: str, secret: str, ytdlp: str, ffmpeg: str, root: str | None = None):
        import requests

        self.store, self.client_id, self.secret = store, client_id, secret
        self.ytdlp, self.ffmpeg = ytdlp, ffmpeg
        self.root = root or rec_root()
        self.session = requests.Session()
        self.token_at = 0.0
        self.running: dict[str, subprocess.Popen] = {}

    def _auth(self):
        from poc import token

        if time.time() - self.token_at > 12 * 3600:
            self.session.headers.update({"Client-Id": self.client_id, "Authorization": f"Bearer {token(self.client_id, self.secret)}"})
            self.token_at = time.time()

    def live_valorant(self, user_ids: list[str]) -> set[str]:
        """Which of these channels are live in VALORANT now (user ids)."""
        self._auth()
        out = set()
        for i in range(0, len(user_ids), 100):
            r = self.session.get("https://api.twitch.tv/helix/streams", params=[("user_id", u) for u in user_ids[i:i + 100]] + [("type", "live")], timeout=20)
            if r.ok:
                out |= {s["user_id"] for s in r.json().get("data", []) if s.get("game_name", "").lower() == "valorant"}
        return out

    def start(self, login: str) -> bool:
        try:
            got = subprocess.run([self.ytdlp, "--no-warnings", "-q", "-g", "-f", "best[height<=720]/best", "--", f"https://www.twitch.tv/{login}"], capture_output=True, text=True, timeout=60)
        except (subprocess.TimeoutExpired, OSError):
            return False
        url = got.stdout.strip().splitlines()[0] if got.returncode == 0 and got.stdout.strip() else ""
        if not url:
            return False
        d = live_dir(login, self.root)
        os.makedirs(d, exist_ok=True)
        log = open(os.path.join(d, "ffmpeg.log"), "ab")
        self.running[login] = subprocess.Popen(
            [self.ffmpeg, "-v", "error", "-i", url, "-map", "0", "-c", "copy",
             "-f", "segment", "-segment_time", str(SEGMENT_S), "-strftime", "1",
             "-segment_list", os.path.join(d, f"list_{int(time.time())}.csv"), "-segment_list_type", "csv",
             os.path.join(d, "seg_%s.ts")],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=log,
        )
        print(f"{time.strftime('%H:%M:%S')} recording {login}", flush=True)
        return True

    def stop(self, login: str):
        p = self.running.pop(login, None)
        if p and p.poll() is None:
            p.terminate()
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()
        print(f"{time.strftime('%H:%M:%S')} stopped {login}", flush=True)

    def tick(self):
        prune(self.root)
        watched = {w["user_id"]: w["login"] for w in self.store.watch_list() if w["user_id"]}
        live = {watched[u] for u in self.live_valorant(list(watched))} if watched else set()
        for login in list(self.running):
            if login not in live or self.running[login].poll() is not None:
                self.stop(login)
        os.makedirs(self.root, exist_ok=True)
        for login in sorted(live):
            if login in self.running or len(self.running) >= MAX_RECORDINGS:
                continue
            if shutil.disk_usage(self.root).free < MIN_FREE_BYTES:
                print("not enough free disk for another recording", flush=True)
                break
            self.start(login)

    def run(self):
        while True:
            try:
                self.tick()
            except Exception as e:  # keep recording whatever one tick hit
                print(f"recorder tick failed: {e}", flush=True)
            time.sleep(TICK_S)


def main() -> int:
    from store import Store
    from verify import ffmpeg_path

    store = Store(os.environ.get("CROSSPOV_DB", os.path.join(HERE, "readings.db")))
    ytdlp = os.environ.get("YTDLP", os.path.join(os.path.dirname(sys.executable), "yt-dlp"))
    Recorder(store, os.environ["TWITCH_CLIENT_ID"], os.environ["TWITCH_CLIENT_SECRET"], ytdlp, ffmpeg_path()).run()
    return 0


if __name__ == "__main__":
    sys.path.insert(0, os.path.join(HERE, "..", "scoreboard_poc"))
    sys.exit(main())
