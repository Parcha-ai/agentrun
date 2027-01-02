import calendar, contextlib, io, os, re, sys, unittest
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
        with contextlib.redirect_stdout(io.StringIO()) as o: S.main(ar, "o/r")
        return o.getvalue()
    def test_made_once(self): L = []; self.assertIn("is made", self.go(L)); self.assertEqual(len(self.made), 1); self.assertIn("already", self.go(L)); self.assertEqual(self.made, [])
    def test_made_for_this_repository(self):
        theirs = {"agent_id": "t", "revision": "r", "definition": {**R.wanted("o/s"), "id": "t", "version": 1}}; L = [theirs]
        self.assertIn("is made", self.go(L)); b = self.made[0]; d = b["definition"]; self.assertEqual(set(b), {"definition"}); self.assertEqual((d["name"], d.get("repo"), d["tool_settings"].get("bash"), len(L)), ("Re-review o/r", None, None, 2))
        self.assertIn("already", self.go(L)); self.assertEqual(self.made, [])
    def test_read_back_otherwise(self):
        with self.assertRaises(R.Stop): self.go([], {"tools": ["bash", "write"]})


def flow(name):
    """(what stands above `jobs:`, {job: its lines}) of a workflow beside this folder, as its text holds it."""
    with open(os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "workflows", name)) as f: head, jobs = f.read().split("\njobs:\n")
    return head, dict(re.findall(r"(?ms)^  ([\w-]+):[^\n]*\n(.*?)(?=^  [\w-]+:|\Z)", jobs))


def under(job, key):
    """{name: value} of the lines under `key:` in a job."""
    m = re.search(rf"(?m)^    {key}:[^\n]*\n((?:      .*\n?)*)", job)
    return dict(re.findall(r"(?m)^      ([\w-]+): ([^#\n]*?)\s*(?:#.*)?$", m[1])) if m else {}


READ, WRITE = "read", "write"


class Workflow(unittest.TestCase):
    def setUp(self): (self.top, self.caller), (self.head, self.jobs) = flow("rereview.yml"), flow("rereview-run.yml")

    def test_the_jobs_and_their_rights(self):
        """`ask`, whose token the run gets, may read and nothing else; the calling job names the most of the four."""
        self.assertEqual(set(self.caller), {"who", "review"}); self.assertEqual(list(self.jobs), ["open", "ask", "write", "close"])
        rights = {n: under(j, "permissions") for n, j in self.jobs.items()}
        self.assertEqual(rights, {"open": {"contents": READ, "pull-requests": READ, "checks": WRITE}, "ask": {"contents": READ, "pull-requests": READ, "issues": READ},
                                  "write": {"contents": READ, "pull-requests": WRITE, "checks": WRITE}, "close": {"contents": READ, "checks": WRITE}})
        self.assertEqual(under(self.caller["who"], "permissions"), {"contents": READ}); self.assertIn("\npermissions: {}\n", self.top); self.assertIn("\npermissions: {}\n", self.head)
        most = {}
        for r in rights.values():
            for k, v in r.items(): most[k] = WRITE if WRITE in (v, most.get(k)) else READ
        self.assertEqual(under(self.caller["review"], "permissions"), most)

    def test_one_ask_for_a_pull_request_at_a_time(self):
        review = self.caller["review"]; self.assertEqual(under(review, "concurrency"), {"group": "rereview-${{ github.event.issue.number }}", "cancel-in-progress": "false"})
        self.assertIn("    uses: ./.github/workflows/rereview-run.yml\n", review); self.assertNotIn("concurrency:", self.head + "".join(self.jobs.values()))
        for key in ("environment:", "runs-on:", "timeout-minutes:", "steps:"): self.assertNotIn(f"    {key}", review)

    def test_only_the_number_goes_from_job_to_job(self):
        self.assertEqual({n: under(j, "outputs") for n, j in (self.caller | self.jobs).items() if under(j, "outputs")}, {"who": {"may": "${{ steps.who.outputs.may }}"}, "open": {"check": "${{ steps.open.outputs.check }}"}})
        taken = [x for j in self.jobs.values() for x in re.findall(r"needs\.[\w.-]+", j)]; self.assertEqual(set(taken), {"needs.open.outputs.check"})
        for j in (self.caller | self.jobs).values(): self.assertNotIn("artifact", j); self.assertNotIn("actions/cache", j)

    def test_no_expression_in_a_run_line(self):
        """Nor in the lines a `run:` runs on to: those indented further than the key."""
        seen = 0
        for j in (self.caller | self.jobs).values():
            lines = j.split("\n")
            for i, line in enumerate(lines):
                if not (m := re.match(r"( *(?:- )?)run:(.*)", line)): continue
                run = [m[2]]
                for more in lines[i + 1:]:
                    if more.strip() and len(more) - len(more.lstrip()) <= len(m[1]): break
                    run.append(more)
                seen += 1; self.assertNotIn("${{", "\n".join(run))
        self.assertEqual(seen, 6)

    def test_environments_and_the_key(self):
        self.assertEqual({n: re.findall(r"(?m)^    environment: (\S+)", j) for n, j in self.jobs.items()}, {"open": ["rereview"], "ask": ["rereview"], "write": ["rereview"], "close": []})
        self.assertRegex(self.head, r"workflow_call:\n    secrets:\n      REREVIEW_AGENTRUN_KEY:\n        required: true")
        self.assertIn("    secrets:\n      REREVIEW_AGENTRUN_KEY: ${{ secrets.REREVIEW_AGENTRUN_KEY }}\n", self.caller["review"])
        for n in ("open", "ask", "write"): self.assertIn("AGENTRUN_API_KEY: ${{ secrets.REREVIEW_AGENTRUN_KEY }}", self.jobs[n])
        self.assertNotIn("secrets.", self.jobs["close"])

    def test_ask_keeps_its_token_to_the_end_of_its_one_step(self):
        """The start is counted first, the checkout keeps no token, and nothing follows the program."""
        ask = self.jobs["ask"]; steps = re.split(r"(?m)^      - ", ask.split("    steps:\n")[1])[1:]
        self.assertEqual(len(steps), 3); self.assertTrue(steps[0].startswith('run: echo "JOB_STARTED=$(date +%s)" >> "$GITHUB_ENV"')); self.assertIn("persist-credentials: false", steps[1]); self.assertTrue(steps[2].startswith("run: python3 -I .github/rereview/rereview.py ask\n"))
        with open(R.__file__) as f: program = f.read()
        self.assertEqual(program.count('"github_token"'), 1); self.assertIn('"github_token"', program.split("def main_ask():")[1].split("\ndef ")[0])
        self.assertEqual([n for n, j in self.jobs.items() if "rereview.py ask" in j], ["ask"])

    def test_when_the_later_jobs_run(self):
        self.assertIn("    needs: open\n    if: needs.open.outputs.check != ''\n", self.jobs["ask"])
        self.assertIn("    needs: [open, ask]\n    if: ${{ !cancelled() }}", self.jobs["write"])
        self.assertIn("    needs: [open, ask, write]\n    if: always() && needs.open.outputs.check != ''\n", self.jobs["close"])
        for n, j in self.jobs.items(): self.assertIn(f"rereview.py {n}\n", j); self.assertIn("ref: ${{ github.event.repository.default_branch }}", j)

    def test_the_settings_stand_once(self):
        """The calling workflow's `env` does not come along: it holds only what `who` reads, the same words as the called one."""
        names = lambda head: dict(re.findall(r"(?m)^  (\w+): ('[^']*'|\S+)", head.split("\nenv:")[1]))
        top, called = names(self.top), names(self.head); self.assertEqual(set(top), {"BOT_TAG", "BOT_APPS"}); self.assertEqual({k: called[k] for k in top}, top)
        self.assertLessEqual({"BOT_APP_ID", "BOT_USER_ID", "REVIEWER_IDS", "AGENTRUN_BASE_URL", "CAP_USD", "AT_ONCE"}, set(called))

    def test_the_limits(self):
        limits = {n: int(m[1]) for n, j in (self.caller | self.jobs).items() if (m := re.search(r"(?m)^    timeout-minutes: (\d+)", j))}
        self.assertEqual(limits, {"who": 3, "open": 25, "ask": 50, "write": 10, "close": 3}); self.assertEqual(sum(limits.values()), 91)
        most = 15  # a run's, where the settings name none
        self.assertEqual(limits["ask"], R.JOB_MINUTES); self.assertLess(limits["ask"], 60)
        self.assertEqual(R.JOB_MINUTES - R.LEFT_MINUTES - most, 5)  # for what comes before the start
        self.assertGreaterEqual(limits["open"], most + 10)  # its turn, and the reading before it


if __name__ == "__main__": unittest.main()
