import io
import os
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from email.utils import formatdate
from unittest import mock

from PIL import Image

import scanner
from store import Store

HERE = os.path.dirname(os.path.abspath(__file__))


def preview(path: str, noisy: bool = False) -> bytes:
    """A 1280x720 preview JPEG with a real HUD strip (from a stream) where the HUD sits.
    `noisy`: a busy picture below it, so the file is big like a real preview."""
    frame = Image.new("RGB", (scanner.W, scanner.H), (40, 60, 50))
    if noisy:
        frame = Image.merge("RGB", [Image.effect_noise((scanner.W, scanner.H), 90).point(lambda v, o=o: (v + o) % 256) for o in (0, 60, 120)])
    frame.paste(Image.open(path).convert("RGB"), (int(scanner.hud.BAND[0] * scanner.W), 0))
    out = io.BytesIO()
    frame.save(out, "JPEG", quality=95)
    return out.getvalue()


# A minute ago: the store keeps 6 hours of readings, so a fixed date made
# this test fail from 6 hours after it was written.
MODIFIED = formatdate(time.time() - 60, usegmt=True)


class FakeResponse:
    def __init__(self, content, status=200, headers=None):
        self.content, self.status_code, self.ok, self.headers = content, status, status < 400, headers or {}


class FakeSession:
    """Twitch's image server: answers 304 when asked "only if changed" about the same picture."""

    def __init__(self, pictures):
        self.pictures, self.asked = pictures, []

    def get(self, url, timeout=0, headers=None):
        headers = headers or {}
        self.asked.append((url, dict(headers)))
        if headers.get("If-Modified-Since") == MODIFIED:
            return FakeResponse(b"", 304)
        data = self.pictures[url.split("/")[-1]]
        if headers.get("Range", "").startswith("bytes=0-"):
            end = int(headers["Range"].split("-")[1])
            return FakeResponse(data[: end + 1], 206, headers={"last-modified": MODIFIED})
        return FakeResponse(data, headers={"last-modified": MODIFIED})


class SweepTest(unittest.TestCase):
    def test_reads_new_pictures_once(self):
        pic = preview(os.path.join(HERE, "testdata", "hud_10_11.png"))
        streams = [{"user_login": "Streamer", "user_id": "1", "thumbnail_url": "https://x.test/a-{width}x{height}"}]
        fake = FakeSession({"a-1280x720": pic})
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d, ThreadPoolExecutor(2) as pool, \
                mock.patch.object(scanner, "live_valorant_streams", return_value=streams), \
                mock.patch.object(scanner.requests, "Session", return_value=fake):
            scanner._local.__dict__.clear()
            store, seen = Store(os.path.join(d, "r.db")), {}
            first = scanner.sweep(None, store, pool, seen)
            self.assertEqual((first["new"], first["read"]), (1, 1))
            rows = store.between(0, 2**62)
            self.assertEqual([(r[0], r[4], r[5]) for r in rows], [("streamer", 10, 11)])
            self.assertEqual(fake.asked[0][1], {"Range": f"bytes=0-{scanner.PARTIAL_BYTES - 1}"}, "only the start of the picture")
            # Same picture next sweep: asked "only if changed", 304, nothing downloaded, read or stored.
            again = scanner.sweep(None, store, pool, seen)
            self.assertEqual((again["new"], again["read"]), (0, 0))
            self.assertEqual(fake.asked[-1][1]["If-Modified-Since"], MODIFIED)
            self.assertEqual(len(store.between(0, 2**62)), 1)
            # Stream gone offline: forgotten.
            with mock.patch.object(scanner, "live_valorant_streams", return_value=[]):
                scanner.sweep(None, store, pool, seen)
            self.assertEqual(seen, {})


class PartialTest(unittest.TestCase):
    def test_the_band_is_read_from_the_start_of_a_preview_or_else_the_whole(self):
        pic = preview(os.path.join(HERE, "testdata", "hud_10_11.png"), noisy=True)
        self.assertGreater(len(pic), 200_000, "a busy picture, bigger than a real preview")
        self.assertIsNone(scanner.hud_strip(pic[:3000]), "ends before the band does")
        self.assertEqual(scanner.hud.read_scores(scanner.hud_strip(pic[:120_000]))[:2], (10, 11), "the start is enough")
        streams = [{"user_login": "Busy", "user_id": "3", "thumbnail_url": "https://x.test/b-{width}x{height}"}]
        fake = FakeSession({"b-1280x720": pic})
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d, ThreadPoolExecutor(2) as pool,                 mock.patch.object(scanner, "PARTIAL_BYTES", 3000),                 mock.patch.object(scanner, "live_valorant_streams", return_value=streams),                 mock.patch.object(scanner.requests, "Session", return_value=fake):
            scanner._local.__dict__.clear()
            store, seen = Store(os.path.join(d, "r.db")), {}
            got = scanner.sweep(None, store, pool, seen)
            self.assertEqual(got["read"], 1, "the band didn't fit in 3000 bytes: read from the whole picture")
            self.assertEqual([h for _, h in fake.asked], [{"Range": "bytes=0-2999"}, {}])


class RestingTest(unittest.TestCase):
    def test_streams_without_a_score_are_looked_at_every_other_sweep(self):
        state = {"misses": scanner.RESTING_AFTER_MISSES - 1}
        self.assertEqual([scanner.resting(state) for _ in range(3)], [False, False, False], "still under the limit")
        state["misses"] = scanner.RESTING_AFTER_MISSES
        self.assertEqual([scanner.resting(state) for _ in range(4)], [True, False, True, False])
        state["misses"] = 0  # a score was read
        self.assertFalse(scanner.resting(state))
        self.assertFalse(scanner.resting({}), "a new stream is always looked at")

    def test_a_scoreless_stream_rests_until_it_shows_a_score(self):
        blank = io.BytesIO()
        Image.new("RGB", (scanner.W, scanner.H), (90, 20, 140)).save(blank, "JPEG", quality=95)
        streams = [{"user_login": "Menus", "user_id": "2", "thumbnail_url": "https://x.test/m-{width}x{height}"}]

        class NewEachTime(FakeSession):
            def get(self, url, timeout=0, headers=None):
                self.asked.append(url)
                img = Image.new("RGB", (scanner.W, scanner.H), (len(self.asked) * 7 % 255, 20, 140))
                out = io.BytesIO()
                img.save(out, "JPEG", quality=95)
                return FakeResponse(out.getvalue())

        fake = NewEachTime({})
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d, ThreadPoolExecutor(2) as pool,                 mock.patch.object(scanner, "live_valorant_streams", return_value=streams),                 mock.patch.object(scanner.requests, "Session", return_value=fake):
            scanner._local.__dict__.clear()
            store, seen = Store(os.path.join(d, "r.db")), {}
            looked = [scanner.sweep(None, store, pool, seen)["asked"] for _ in range(scanner.RESTING_AFTER_MISSES + 4)]
        self.assertEqual(looked, [1] * scanner.RESTING_AFTER_MISSES + [0, 1, 0, 1])


if __name__ == "__main__":
    unittest.main()
