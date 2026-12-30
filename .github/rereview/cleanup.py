"""Deletes the re-reviews' runs, whole, one day after they were made; the review stands on GitHub, the cost with the
workspace's usage. A run that failed or was refused stays for a person to read, seven days at most, and so does one named in
KEEP. It stops at the first run that is not the reviewer's, and it asks again afterwards what is still there. The log of a
public repository is public: numbers only."""
import calendar, os, sys, time, urllib.parse
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import rereview as R
DAY, WEEK, WAIT = 86400, 7 * 86400, 10


def due(ar, now, keep):
    """The runs to delete: every state, archived ones too, which a list leaves out unless asked."""
    runs = {}
    for archived in ("false", "true"):
        at = ""
        while True:
            a = ar("GET", f"/runs?limit=100&archived={archived}" + (f"&cursor={urllib.parse.quote(at, safe='')}" if at else "")); runs.update({r["run_id"]: r for r in a["runs"]}); at = a["next_cursor"]
            if not at: break
    mine = set()
    for archived in ("false", "true"):
        at = ""
        while True:
            a = ar("GET", f"/runs?limit=100&archived={archived}&label=" + urllib.parse.quote(":".join(*R.LABEL.items()), safe="") + (f"&cursor={urllib.parse.quote(at, safe='')}" if at else "")); mine |= {r["run_id"] for r in a["runs"]}; at = a["next_cursor"]
            if not at: break
    if set(runs) - mine: raise SystemExit("this workspace holds a run that is not the reviewer's: stopped, nothing deleted")
    age = lambda r: now - calendar.timegm(time.strptime(r["created_at"][:19], "%Y-%m-%dT%H:%M:%S"))
    return [r for r in runs.values() if age(r) > (DAY if r["status"] == "completed" and r["run_id"] not in keep else WEEK)]


def main(ar, delete, now, keep=(), sleep=time.sleep):
    L = due(ar, now, keep)
    if not delete: return print(len(L), "runs are due; this was only the count, nothing deleted")
    for r in L:
        if r["cost"]["usd"] is None: continue  # its bill is not booked yet: next time
        for again in (True, False):
            try: ar("DELETE", f"/runs/{r['run_id']}"); break
            except RuntimeError as e:
                code = str(e).rsplit(" ", 1)[-1]
                if code in ("404", "409", "410"): break  # gone, or not yet: the count below tells
                if code == "503" and again: sleep(WAIT); continue
                raise SystemExit(f"stopped: the server answered {code}") from None
    left = len(due(ar, now, keep)); print(len(L), "runs were due,", left, "are still there")
    if left: raise SystemExit("not everything that was due is gone")


if __name__ == "__main__": main(R.Http(R.env("AGENTRUN_BASE_URL"), R.env("AGENTRUN_API_KEY")), R.env("DELETE", "") == "yes", time.time(), R.env("KEEP", "").split())
