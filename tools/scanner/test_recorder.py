import os
import tempfile
import time
import unittest

import recorder as R
from store import Store


def fake_recording(root, login, starts, length=6.0, list_name="list_1.csv"):
    d = R.live_dir(login, root)
    os.makedirs(d, exist_ok=True)
    rows = []
    t = 100.0
    for s in starts:
        name = f"seg_{s}.ts"
        with open(os.path.join(d, name), "wb") as f:
            f.write(b"x" * 10)
        rows.append(f"{name},{t:.3f},{t + length:.3f}")
        t += length
    with open(os.path.join(d, list_name), "w") as f:
        f.write("\n".join(rows) + "\n")


class RecorderTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()

    def test_freezes_the_pieces_covering_a_match_into_a_vod_playlist(self):
        start = 1_797_500_000
        fake_recording(self.root, "c1zot", [start + 6 * i for i in range(400)])  # 40 minutes
        got = R.freeze("C1zot", (start + 600) * 1000, (start + 1800) * 1000, self.root)
        self.assertIsNotNone(got)
        self.assertLessEqual(got["startMs"], (start + 600 - R.FREEZE_BEFORE_S + 6) * 1000)
        self.assertGreaterEqual(got["startMs"], (start + 600 - R.FREEZE_BEFORE_S - 6) * 1000)
        text = open(R.served_file(got["id"], "index.m3u8", self.root)).read()
        self.assertIn("#EXT-X-ENDLIST", text)
        self.assertIn("#EXTINF:6.000,", text)
        first = [l for l in text.splitlines() if l.startswith("seg_")][0]
        self.assertIsNotNone(R.served_file(got["id"], first, self.root))
        self.assertAlmostEqual(got["durationSec"], 6 * text.count("#EXTINF"), places=1)

    def test_a_recording_started_mid_match_gives_the_rest_of_it(self):
        start = 1_797_500_000
        fake_recording(self.root, "late", [start + 1000 + 6 * i for i in range(100)])  # 1000-1600 s in
        got = R.freeze("late", start * 1000, (start + 1800) * 1000, self.root)
        self.assertIsNotNone(got)
        self.assertEqual(got["startMs"], (start + 1000) * 1000)  # after the match start: negative offset
        self.assertAlmostEqual(got["durationSec"], 600, places=1)

    def test_no_copy_with_only_a_few_minutes_or_nothing(self):
        start = 1_797_500_000
        fake_recording(self.root, "short", [start + 1700 + 6 * i for i in range(50)])  # 100 s of the match
        self.assertIsNone(R.freeze("short", start * 1000, (start + 1800) * 1000, self.root))
        self.assertIsNone(R.freeze("nobody", start * 1000, (start + 1800) * 1000, self.root))

    def test_a_dropped_stream_ends_the_run(self):
        start = 1_797_500_000
        fake_recording(self.root, "drop", [start + 6 * i for i in range(50)] + [start + 600 + 6 * i for i in range(50)])
        got = R.freeze("drop", (start + 100) * 1000, (start + 900) * 1000, self.root)
        text = open(R.served_file(got["id"], "index.m3u8", self.root)).read()
        self.assertEqual(text.count("#EXTINF"), 50, "only the run around the match start")

    def test_only_frozen_files_are_served(self):
        self.assertIsNone(R.served_file("../../etc", "passwd", self.root))
        self.assertIsNone(R.served_file("a" * 32, "../meta.json", self.root))
        self.assertIsNone(R.served_file("a" * 32, "index.m3u8", self.root), "no such recording")

    def test_old_pieces_are_pruned(self):
        now = time.time()
        fake_recording(self.root, "old", [int(now) - R.KEEP_S - 100, int(now) - 10])
        R.prune(self.root, now)
        left = sorted(os.listdir(R.live_dir("old", self.root)))
        self.assertEqual([n for n in left if n.startswith("seg_")], [f"seg_{int(now) - 10}.ts"])

    def test_watch_list_honours_opt_outs(self):
        store = Store(os.path.join(self.root, "r.db"))
        self.assertTrue(store.watch_add("C1zot", "1047208220"))
        self.assertFalse(store.watch_add("someone", ""), "needs a channel id")
        self.assertEqual(store.watch_list(), [{"login": "c1zot", "user_id": "1047208220"}])
        store.opt_out("c1zot")
        self.assertEqual(store.watch_list(), [])
        self.assertFalse(store.watch_add("c1zot", "1047208220"), "never again once opted out")
        self.assertEqual(store.watch_list(now_ms=int(time.time() * 1000) + 40 * 86_400_000), [], "long unseen")


if __name__ == "__main__":
    unittest.main()
