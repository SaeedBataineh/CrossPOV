import os
import tempfile
import time
import unittest

from api import LIVE_MAX_AGE_MS, Matcher, parse_live
from store import Store
from test_matcher import ROUNDS, START, WINNERS, reading

NOW = START + ROUNDS[9].start_ms + 50_000  # round 10 being played


def live_body(upto=9, start=START):
    """What the app sends: when each round was decided (the score changed) and by whom, from the Blue player's side."""
    return {"startedAt": start, "decided": [{"atMs": ROUNDS[i + 1].start_ms, "won": "ally" if WINNERS[i] == "Blue" else "enemy"} for i in range(upto)]}


class LiveTest(unittest.TestCase):
    def setUp(self):
        self.store = Store(os.path.join(tempfile.mkdtemp(), "r.db"))
        rows = [reading("streamer", i, "Red") for i in (2, 5, 8)] + [reading("other", i, "Blue", into=5_000) for i in (0, 4)]
        self.store.add([(r.login, "uid-" + r.login, r.taken_ms, r.uncertain_ms, r.left, r.right, None, 1.5) for r in rows])

    def watched(self):
        return [w["login"] for w in self.store.watch_list(now_ms=NOW)]

    def test_rounds_start_when_the_one_before_was_decided(self):
        start, rounds = parse_live(live_body(3), NOW)
        self.assertEqual(start, START)
        self.assertEqual([r.start_ms for r in rounds], [0, ROUNDS[1].start_ms, ROUNDS[2].start_ms, ROUNDS[3].start_ms])
        self.assertEqual([r.winner for r in rounds], ["ally", "ally", "enemy", None])

    def test_bad_bodies_are_refused(self):
        for body in ({"startedAt": NOW + 60_000}, {"startedAt": NOW - LIVE_MAX_AGE_MS - 1},
                     {"startedAt": START, "decided": [{"atMs": 1000, "won": "Blue"}]},
                     {"startedAt": START, "decided": [{"atMs": -5, "won": "ally"}]}):
            with self.assertRaises(ValueError):
                parse_live(body, NOW)

    def test_a_stream_showing_the_live_score_is_recorded_from_now_on(self):
        m = Matcher(self.store, None, saves_vod=lambda uid, start: False)
        start, rounds = parse_live(live_body(), NOW)
        self.assertEqual(m.live_streams(start, NOW, rounds), ["streamer"])
        self.assertEqual(self.watched(), ["streamer"])
        self.assertEqual(m.live_streams(start, NOW, rounds), [], "not looked up again for a while")

    def test_streams_that_save_vods_or_cant_be_checked_arent_recorded(self):
        start, rounds = parse_live(live_body(), NOW)
        for answer in (True, None):
            m = Matcher(self.store, None, saves_vod=lambda uid, start, a=answer: a)
            self.assertEqual(m.live_streams(start, NOW, rounds), [])
        self.assertEqual(self.watched(), [])

    def test_too_early_in_the_match_to_tell(self):
        m = Matcher(self.store, None, saves_vod=lambda uid, start: False)
        self.assertEqual(m.live(live_body(2), now_ms=START + ROUNDS[2].start_ms + 10_000)["status"], "early")
        self.assertEqual(m.live(live_body(), now_ms=NOW)["status"], "queued")
        for _ in range(100):
            if self.watched():
                break
            time.sleep(0.02)
        self.assertEqual(self.watched(), ["streamer"])


if __name__ == "__main__":
    unittest.main()
