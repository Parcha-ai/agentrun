import calendar, contextlib, io, os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import cleanup as C, rereview as R, setup_agent as S
NOW = calendar.timegm((2027, 1, 20, 0, 0, 0)); run = lambda i, day, st="completed", mine=True, usd=1, arch=False: {"run_id": i, "status": st, "created_at": f"2027-01-{day:02d}T00:00:00.5Z", "cost": {"usd": usd}, "mine": mine, "arch": arch}


class Clean(unittest.TestCase):
    def setUp(self): self.runs = [run("new", 19), run("done", 17), run("away", 16, arch=True), run("failed", 16, "failed"), run("failed-old", 11, "failed"), run("disputed", 16)]; self.no = {}; self.log = []
    def ar(self, m, p):
        if m == "GET":
            L = [r for r in self.runs if r["arch"] == ("archived=true" in p) and (r["mine"] or "label=" not in p)]; k = int(p.split("cursor=")[1]) if "cursor=" in p else 0; return {"runs": L[k:k + 2], "next_cursor": str(k + 2) if k + 2 < len(L) else None}
        i = p.split("/")[-1]; self.log.append(i); c = self.no.get(i, [])
        if c: raise RuntimeError(f"DELETE /runs/{i}: {c.pop(0)}")
        self.runs = [r for r in self.runs if r["run_id"] != i]
    def go(self, delete=True):
        with contextlib.redirect_stdout(io.StringIO()) as o: C.main(self.ar, delete, NOW, ("disputed",), lambda s: None)
        return o.getvalue()
    def left(self): return [r["run_id"] for r in self.runs]
    def test_count_only(self): self.assertIn("3 runs are due", self.go(False)); self.assertEqual(self.log, [])
    def test_after_a_day(self): o = self.go(); self.assertEqual(self.left(), ["new", "failed", "disputed"]); self.assertNotIn("done", o)  # no run is named in a public log
    def test_not_ours(self):
        for r in (run("x", 19, mine=False), run("x", 1, mine=False, arch=True)):
            self.runs.append(r)
            with self.assertRaises(SystemExit): self.go()
            self.assertEqual(self.log, []); self.runs.pop()
    def test_not_yet(self):
        self.no = {"done": ["409"]}
        with self.assertRaises(SystemExit): self.go()
        self.assertEqual(self.left()[:2], ["new", "done"]); self.go(); self.assertNotIn("done", self.left())
    def test_no_bill_yet(self):
        self.runs[1]["cost"]["usd"] = None
        with self.assertRaises(SystemExit): self.go()
        self.assertNotIn("done", self.log)
    def test_disk_away(self): self.no = {"done": ["503"]}; self.go(); self.assertEqual(self.log.count("done"), 2)
    def test_refused(self):
        for c in (["401"], ["403"], ["500"], ["503", "503"]):
            self.log = []; self.no = {"done": c}
            with self.assertRaises(SystemExit): self.go()
            self.assertEqual(set(self.log), {"done"})


class Setup(unittest.TestCase):
    def go(self, agents, change=None):
        self.made = []
        def ar(m, p, body=None):
            if m == "GET": return {"agents": agents, "next_cursor": None}
            self.made.append(body); d = {**body["definition"], "id": "n", "version": 1, "place": {"mode": "sandbox", "box": "daytona"}, **(change or {})}; agents.append({"agent_id": "n", "revision": "r", "definition": d})
        with contextlib.redirect_stdout(io.StringIO()) as o: S.main(ar)
        return o.getvalue()
    def test_made_once(self): L = []; self.assertIn("is made", self.go(L)); self.assertEqual(len(self.made), 1); self.assertIn("already", self.go(L)); self.assertEqual(self.made, [])
    def test_read_back_otherwise(self):
        with self.assertRaises(R.Stop): self.go([], {"tools": ["bash", "write"]})


if __name__ == "__main__": unittest.main()
