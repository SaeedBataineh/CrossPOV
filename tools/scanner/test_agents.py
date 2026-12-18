import json
import os
import unittest

from PIL import Image

import agents as A
from agents import Lineup

HERE = os.path.dirname(os.path.abspath(__file__))
ICONS = {k: [A.unpack(m) for m in v] for k, v in json.load(open(os.path.join(HERE, "testdata", "ability_icons32.json"))).items()}


def frame(name: str) -> Image.Image:
    """A 1280x720 frame with only the ability band of a real one (the test data keeps just that)."""
    f = Image.new("RGB", (1280, 720), (90, 90, 90))
    f.paste(Image.open(os.path.join(HERE, "testdata", name)), (300, 640))
    return f


def team(*names):
    return {n: ICONS[n] for n in names}


class AgentsTest(unittest.TestCase):
    def test_reads_the_agent_from_the_ability_icons(self):
        self.assertEqual(A.frame_vote(A.frame_scores(frame("hud_jett.jpg"), team("Omen", "Jett", "Sage", "Sova", "Reyna"))), "Jett")

    def test_stretched_resolutions_are_read_too(self):
        self.assertEqual(A.frame_vote(A.frame_scores(frame("hud_phoenix_stretched.jpg"), team("Phoenix", "Killjoy", "Clove", "Omen", "Sage"))), "Phoenix")

    def test_no_hud_means_no_answer(self):
        blank = Image.new("RGB", (1280, 720), (90, 90, 90))
        self.assertIsNone(A.frame_vote(A.frame_scores(blank, team("Phoenix", "Jett", "Omen"))))
        self.assertIsNone(A.frame_vote(A.frame_scores(frame("hud_jett.jpg"), team("Phoenix", "Omen", "Sage"))), "the agent shown isn't a candidate")

    def test_votes_need_enough_agreeing_frames(self):
        jett = frame("hud_jett.jpg")
        cands = team("Omen", "Jett", "Sage")
        self.assertEqual(A.identify(lambda t: jett, [1, 2, 3, 4], cands)[0], "Jett")
        self.assertIsNone(A.identify(lambda t: jett if t < 3 else None, [1, 2, 3, 4], cands)[0], "two frames aren't enough")

    def test_a_sweep_allows_for_spectated_teammates(self):
        self.assertEqual(A.sweep_verdict({"Jett": 9, "Sova": 3, "Reyna": 1}), "Jett")
        self.assertIsNone(A.sweep_verdict({"Jett": 6, "Sova": 4}), "not a clear lead")
        self.assertIsNone(A.sweep_verdict({"Jett": 4}), "too few frames")
        jett, cands = frame("hud_jett.jpg"), team("Omen", "Jett", "Sage")
        blank = Image.new("RGB", (1280, 720), (90, 90, 90))
        # Most frames in menus or unreadable, a third with the HUD: still enough.
        agent, detail = A.identify_sweep(lambda t: jett if int(t) % 3 == 0 else blank, [float(i) for i in range(18)], cands)
        self.assertEqual((agent, detail["votes"]), ("Jett", {"Jett": 6}))

    def test_sweep_moments_cover_the_match(self):
        ms = A.sweep_moments(100.0, 1000.0)
        self.assertEqual(len(ms), 40)
        self.assertTrue(100 < ms[0] < 125 and 1075 < ms[-1] < 1100)
        self.assertEqual(len(A.sweep_moments(0.0, 5000.0)), A.SWEEP_MAX)

    def test_only_moments_with_the_whole_team_alive(self):
        lineup = [Lineup("Jett", [150_000]), Lineup("Omen", [])]
        moments = A.safe_moments([0, 100_000, 200_000], lineup)
        self.assertEqual(len(moments), 3)
        self.assertTrue(40_000 <= moments[0] <= 75_000)
        self.assertTrue(140_000 <= moments[1] < 147_000, "before the first death that round")
        self.assertEqual(A.safe_moments([0, 100_000], [Lineup("Jett", [100_010]), Lineup("Omen", [])])[1:], [], "died too early: no moment")

    def test_candidates_by_agent_name(self):
        lineup = [Lineup("JETT", []), Lineup("Omen", [])]
        self.assertEqual(set(A.team_candidates(ICONS, lineup)), {"JETT", "Omen"})
        self.assertEqual(A.team_candidates(ICONS, [Lineup("Jett", []), Lineup("Jett", [])]), {}, "repeated agent")
        self.assertEqual(A.team_candidates(ICONS, [Lineup("Jett", []), Lineup("NewAgent", [])]), {}, "unknown agent")

    def test_packing_round_trips(self):
        img = Image.new("L", (64, 64), 0)
        img.paste(255, (0, 0, 32, 64))
        m = A.unpack(A.pack(img))
        self.assertEqual(m[:, :16].mean(), 1.0)
        self.assertEqual(m[:, 16:].mean(), 0.0)


if __name__ == "__main__":
    unittest.main()
