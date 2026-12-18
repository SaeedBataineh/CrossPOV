import json
import os
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

from api import MAX_JOBS, Matcher, Seen, answer_aad, check_signature, judge, make_handler, request_aad, seal, signature, unseal, _duration_s
from verify import Verdict
from store import Store
from test_matcher import LENGTH, ROUNDS, START, TEAMS, reading

KEY = b"k" * 40


def signed(method, path, body=b"", key=KEY, ts=None):
    ts = str(int(ts if ts is not None else time.time()))
    return {"X-CrossPOV-Time": ts, "X-CrossPOV-Signature": signature(key, ts, method, path, body)}


def call(base, method, path, payload=None, sign=True, enc=True):
    """A request as the CrossPOV server sends it: sealed and signed; the answer unsealed."""
    ts = str(int(time.time()))
    body = seal(KEY, json.dumps(payload).encode(), request_aad(ts, method, path)) if payload is not None and enc else (json.dumps(payload).encode() if payload is not None else b"")
    headers = {"X-CrossPOV-Time": ts, "X-CrossPOV-Signature": signature(KEY, ts, method, path, body)} if sign else {}
    if enc:
        headers["X-CrossPOV-Enc"] = "1"
    req = urllib.request.Request(base + path, data=body if method == "POST" else None, headers=headers, method=method)
    raw = urllib.request.urlopen(req).read()
    return json.loads(unseal(KEY, raw, answer_aad(ts, headers["X-CrossPOV-Signature"])))


MATCH = {
    "id": "m1", "startedAt": START, "lengthMs": LENGTH, "teams": list(TEAMS),
    "rounds": [{"startMs": r.start_ms, "winner": r.winner} for r in ROUNDS],
}


class ApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(os.path.join(self.tmp, "r.db"))
        rows = [reading("streamer", i, "Red") for i in (2, 5, 8, 11)] + [reading("other", i, "Blue", into=5_000) for i in (0,)]
        self.store.add([(r.login, "uid-" + r.login, r.taken_ms, r.uncertain_ms, r.left, r.right, None, 1.5) for r in rows])
        self.verified = []
        self.lineups = []

        def fake_verify(login, user_id, start, rounds, teams, team, events=(), lineup=None):
            self.verified.append(login)
            self.lineups.append(lineup)
            return {"login": login, "userId": user_id, "team": team, "delaySec": 15} if login == "streamer" else None

        self.matcher = Matcher(self.store, fake_verify)

    def test_signatures(self):
        body = b'{"a":1}'
        self.assertTrue(check_signature(KEY, signed("POST", "/match", body), "POST", "/match", body))
        self.assertFalse(check_signature(KEY, signed("POST", "/match", body, key=b"x" * 40), "POST", "/match", body), "wrong key")
        self.assertFalse(check_signature(KEY, signed("POST", "/match", body), "POST", "/match", b'{"a":2}'), "changed body")
        self.assertFalse(check_signature(KEY, signed("POST", "/match", body, ts=time.time() - 3600), "POST", "/match", body), "replayed later")
        self.assertFalse(check_signature(KEY, {}, "POST", "/match", body), "unsigned")

    def test_background_job_finds_and_confirms(self):
        self.assertEqual(self.matcher.request(MATCH), {"status": "pending"})
        for _ in range(100):
            res = self.matcher.request(MATCH)
            if res["status"] == "done":
                break
            time.sleep(0.02)
        self.assertEqual([s["login"] for s in res["streams"]], ["streamer"])
        self.assertEqual(res["streams"][0]["team"], "Red")
        self.assertEqual(self.verified, ["streamer"], "only real candidates are checked against VODs")

    def test_the_streamers_team_lineup_goes_to_the_vod_check(self):
        lineup = [{"team": "Red", "agent": "Jett", "deathsMs": [90_000]}, {"team": "Blue", "agent": "Omen"}, {"team": "Red", "agent": "Sage"}]
        self.matcher.request({**MATCH, "lineup": lineup})
        for _ in range(100):
            if self.matcher.request({**MATCH, "lineup": lineup})["status"] == "done":
                break
            time.sleep(0.02)
        self.assertEqual([(p.agent, p.deaths_ms) for p in self.lineups[0]], [("Jett", [90_000]), ("Sage", [])], "only the streamer's team")

    def test_a_clean_find_without_a_vod_is_still_reported(self):
        def no_vod(login, user_id, start, rounds, teams, team, events=(), lineup=None):
            return {"login": login, "userId": user_id, "displayName": login, "team": team, "noVod": True}

        m = Matcher(self.store, no_vod)
        m.request(MATCH)
        for _ in range(100):
            res = m.request(MATCH)
            if res["status"] == "done":
                break
            time.sleep(0.02)
        self.assertEqual([(s["login"], s.get("noVod")) for s in res["streams"]], [("streamer", True)])

    def test_a_weak_find_without_a_vod_is_dropped(self):
        from api import strong_without_vod
        from matcher import Hit

        self.assertTrue(strong_without_vod(Hit("a", "Red", 4, 3, 0)))
        self.assertFalse(strong_without_vod(Hit("a", "Red", 3, 3, 0)), "the bare minimum isn't enough without a VOD")
        self.assertFalse(strong_without_vod(Hit("a", "Red", 6, 4, 1)), "nothing may contradict it")

    def test_http_server(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(KEY, self.matcher, self.store))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            self.assertEqual(call(base, "POST", "/match", MATCH)["status"], "pending")
            for unsafe in ({"sign": False}, {"enc": False}):
                with self.assertRaises(urllib.error.HTTPError) as e:
                    call(base, "POST", "/match", MATCH, **unsafe)
                self.assertEqual(e.exception.code, 401, f"refused: {unsafe}")
            self.assertEqual(call(base, "GET", "/health")["streams"], 2)
            # The same signed request again (someone on the way replaying it): refused.
            ts = str(int(time.time()))
            body = seal(KEY, json.dumps(MATCH).encode(), request_aad(ts, "POST", "/match"))
            headers = {"X-CrossPOV-Time": ts, "X-CrossPOV-Signature": signature(KEY, ts, "POST", "/match", body), "X-CrossPOV-Enc": "1"}
            urllib.request.urlopen(urllib.request.Request(base + "/match", data=body, headers=headers, method="POST"))
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(urllib.request.Request(base + "/match", data=body, headers=headers, method="POST"))
            self.assertEqual(e.exception.code, 401, "replayed")
            # Sealed for another path: signed fine, but it doesn't open.
            body = seal(KEY, json.dumps(MATCH).encode(), request_aad(ts, "POST", "/verify"))
            headers = {"X-CrossPOV-Time": ts, "X-CrossPOV-Signature": signature(KEY, ts, "POST", "/match", body), "X-CrossPOV-Enc": "1"}
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(urllib.request.Request(base + "/match", data=body, headers=headers, method="POST"))
            self.assertEqual(e.exception.code, 400)
        finally:
            server.shutdown()

    def test_judging_a_linked_channel(self):
        def runner(results):
            return lambda side: results[side]
        ok = Verdict(True, 30, 4, 4)
        miss = Verdict(False, 0, 4, 0, "scores don't match")
        hidden = Verdict(False, None, 1, 0)
        some = Verdict(False, 15, 4, 3, "only some scores matched")
        self.assertEqual(judge(runner({"Blue": ok, "Red": miss}), TEAMS, "Blue")["verdict"], "match")
        self.assertEqual(judge(runner({"Blue": ok, "Red": miss}), TEAMS, "Blue")["delaySec"], 30)
        self.assertEqual(judge(runner({"Blue": miss, "Red": ok}), TEAMS, "Blue")["verdict"], "otherTeam", "picked a player on the wrong side")
        self.assertEqual(judge(runner({"Blue": miss, "Red": miss}), TEAMS, "Blue")["verdict"], "different", "another game")
        self.assertEqual(judge(runner({"Blue": hidden, "Red": miss}), TEAMS, "Blue")["verdict"], "unknown", "HUD hidden: can't tell")
        self.assertEqual(judge(runner({"Blue": some, "Red": miss}), TEAMS, "Blue")["verdict"], "unknown", "mostly agrees: don't call it different")
        lookalike = Verdict(False, 15, 8, 5, "only some scores matched")
        self.assertEqual(judge(runner({"Blue": lookalike, "Red": miss}), TEAMS, "Blue")["verdict"], "different",
                         "same early scores, then two moments of another game: not this match")

    def test_verify_request_runs_in_the_background(self):
        calls = []

        def examine(login, start, rounds, teams, team, events=(), mode="check"):
            calls.append((login, team) if mode == "check" else (login, team, mode, list(events)))
            return {"verdict": "different", "checked": 4, "agreed": 0}

        m = Matcher(self.store, lambda *a: None, examine)
        body = {**MATCH, "login": "WTFslump", "team": "Blue"}
        self.assertEqual(m.verify_request(body), {"status": "pending"})
        for _ in range(100):
            res = m.verify_request(body)
            if res["status"] == "done":
                break
            time.sleep(0.02)
        self.assertEqual(res["verdict"], "different")
        self.assertEqual(calls, [("wtfslump", "Blue")], "one check per match, channel and side")
        with self.assertRaises(ValueError):
            m.verify_request({**MATCH, "login": "x", "team": "Blue"})
        with self.assertRaises(ValueError):
            m.verify_request({**MATCH, "login": "someone", "team": "Green"})
        self.assertEqual(Matcher(self.store, lambda *a: None).verify_request(body)["verdict"], "unknown", "no VOD reader: never a wrong no")
        # Found by name: only the shift is measured, with the rounds that ended by elimination.
        shift = {**body, "mode": "shift", "events": [{"decidedMs": 130620, "round": 0}]}
        for _ in range(100):
            if m.verify_request(shift)["status"] == "done":
                break
            time.sleep(0.02)
        self.assertEqual(calls[-1], ("wtfslump", "Blue", "shift", [(130620, 0)]))

    def test_streamer_accounts_over_http(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(KEY, self.matcher, self.store))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_address[1]}"

        def post(path, payload, sign=True):
            return call(base, "POST", path, payload, sign=sign)

        try:
            self.assertEqual(post("/links/save", {"links": [{"puuid": "p-main", "login": "NaturE", "kind": "main", "source": "name"},
                                                             {"puuid": "p-smurf", "login": "nature", "kind": "smurf", "source": "submitted"}]})["saved"], 2)
            found = post("/links/lookup", {"puuids": ["p-main", "p-smurf", "someone-else"]})["links"]
            self.assertEqual(sorted((l["puuid"], l["login"], l["kind"]) for l in found), [("p-main", "nature", "main"), ("p-smurf", "nature", "smurf")])
            with self.assertRaises(urllib.error.HTTPError) as e:
                post("/links/lookup", {"puuids": ["p-main"]}, sign=False)
            self.assertEqual(e.exception.code, 401, "only the CrossPOV server may ask")
            self.assertEqual({l["puuid"]: l["source"] for l in found}, {"p-main": "name", "p-smurf": "submitted"})
            # A channel named like a player but seen streaming another game: only name-only links go.
            self.assertEqual(post("/links/forget", {"links": [{"puuid": "p-main", "login": "nature"}, {"puuid": "p-smurf", "login": "nature"}]})["removed"], 1)
            self.assertEqual([l["puuid"] for l in post("/links/lookup", {"puuids": ["p-main", "p-smurf"]})["links"]], ["p-smurf"])
            self.assertEqual(post("/links/save", {"links": [{"puuid": "p-main", "login": "nature", "kind": "main", "source": "name"}]})["saved"], 1,
                             "forgetting isn't a block: a real match can save it again")
            self.store.opt_out("nature")
            self.assertEqual(post("/links/lookup", {"puuids": ["p-main", "p-smurf"]})["links"], [], "a removed streamer is gone")
        finally:
            server.shutdown()

    def test_a_link_proven_wrong_is_forgotten_unless_submitted(self):
        self.store.save_links([{"puuid": "p1", "login": "keek", "userId": "1", "kind": "main", "source": "scoreboard"},
                               {"puuid": "p2", "login": "mine", "userId": "2", "kind": "main", "source": "submitted"}])
        self.assertEqual(self.store.forget_links([{"puuid": "p1", "login": "keek"}]), 0, "not proven: only name links go")
        self.assertEqual(self.store.forget_links([{"puuid": "p1", "login": "keek", "proven": True}, {"puuid": "p2", "login": "mine", "proven": True}]), 1)
        self.assertEqual([l["login"] for l in self.store.links_for(["p1", "p2"])], ["mine"])

    def test_forgetting_a_channel_by_hand(self):
        self.store.save_links([{"puuid": "a", "login": "deku", "kind": "main", "source": "name"},
                               {"puuid": "b", "login": "deku", "kind": "smurf", "source": "scoreboard"},
                               {"puuid": "c", "login": "other", "kind": "main", "source": "name"}])
        self.assertEqual(self.store.forget_channel("DEKU", name_only=True), 1)
        self.assertEqual(sorted(l["puuid"] for l in self.store.links_for(["a", "b", "c"])), ["b", "c"])
        self.assertEqual(self.store.forget_channel("deku"), 1)
        self.assertEqual([l["puuid"] for l in self.store.links_for(["a", "b", "c"])], ["c"])
        self.store.save_links([{"puuid": "a", "login": "deku", "kind": "main", "source": "name"}])
        self.assertEqual(len(self.store.links_for(["a"])), 1, "not blocked, unlike remove")

    def test_sealing_matches_the_server(self):
        # Sealed by server/src/scanner.ts seal("k" * 40, ..., "req.1700000000.POST /match").
        blob = b"9ZqUQHDNfQPRUuFIGwTYp0sqS8p9FvEavkTMsC+fyWTxg2Bpx06W0roxAxEdrxY="
        self.assertEqual(unseal(KEY, blob, "req.1700000000.POST /match"), b'{"hello":"scanner"}')
        with self.assertRaises(Exception):
            unseal(KEY, blob, "req.1700000000.POST /verify")
        with self.assertRaises(Exception):
            unseal(b"x" * 40, blob, "req.1700000000.POST /match")

    def test_a_signature_works_once(self):
        seen = Seen()
        self.assertTrue(seen.first_time("abc", now=1000))
        self.assertFalse(seen.first_time("abc", now=1001))
        self.assertTrue(seen.first_time("abc", now=1000 + 10_000), "long after it would fail the time check anyway")

    def test_waits_for_the_last_readings_before_looking(self):
        from api import readings_ready_at
        ready = readings_ready_at(START, LENGTH)
        self.assertGreater(ready, START + LENGTH)
        self.assertEqual(self.matcher.request(MATCH, now_ms=ready - 1), {"status": "pending"})
        self.assertNotIn("m1", self.matcher.results, "no job, nothing cached")
        self.assertEqual(self.matcher.request(MATCH, now_ms=ready), {"status": "pending"})
        self.assertIn("m1", self.matcher.results, "job started")

    def test_too_many_jobs_answer_busy(self):
        gate = threading.Event()
        m = Matcher(self.store, lambda *a, **k: gate.wait(5) and None)
        try:
            for i in range(MAX_JOBS):
                self.assertEqual(m.request({**MATCH, "id": f"m{i}"})["status"], "pending")
            self.assertEqual(m.request({**MATCH, "id": "one-more"}), {"status": "busy"})
            self.assertEqual(m.request({**MATCH, "id": "one-more"}), {"status": "busy"}, "never stored as pending")
        finally:
            gate.set()
        for _ in range(100):
            if m.jobs == 0:
                break
            time.sleep(0.05)
        self.assertEqual(m.jobs, 0)
        self.assertEqual(m.request({**MATCH, "id": "one-more"})["status"], "pending")

    def test_twitch_durations(self):
        self.assertEqual(_duration_s("1h2m3s"), 3723)
        self.assertEqual(_duration_s("45m"), 2700)


if __name__ == "__main__":
    unittest.main()
