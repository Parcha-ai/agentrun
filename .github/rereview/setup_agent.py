"""Makes the reviewer's agent from agent.json, once, and reads it back. Its key may change agents, so it lives in an
environment of its own that a person has to approve, and is deleted right after."""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import rereview as R


def main(ar, repo):
    want = R.wanted(repo)
    if not R.bare(want): raise SystemExit("agent.json asks for more than a shell: nothing made")
    try: R.reviewer(ar, repo); print("The agent is already there, word for word.")
    except R.Stop:
        if any(R.same(a["definition"], want) for a in ar("GET", "/agents?limit=100")["agents"]): raise SystemExit("more than one such agent is there: nothing made")
        ar("POST", "/agents", {"definition": want}); R.reviewer(ar, repo); print("The agent is made and reads back word for word.")
    print("::warning::NOW DELETE THE KEY reviewer-setup in the workspace and the secret REREVIEW_SETUP_KEY here. Nothing needs them again until agent.json changes.")


if __name__ == "__main__": main(R.Http(R.env("AGENTRUN_BASE_URL"), R.env("AGENTRUN_API_KEY")), R.env("GITHUB_REPOSITORY"))
