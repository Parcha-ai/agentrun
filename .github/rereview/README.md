# Re-review

**Only a person resolves a thread to settle a finding. An agent answers in the thread and leaves it open.**

- A thread resolved by a person with write access counts as settled. The review says how many there were and which.
- An answer in the thread goes to the reviewer at the next re-review, as a claim to check in the code. The reviewer may take
  the finding back, with its reason in the review. It never takes back a P0: that needs a mend or a person.
- When the reviewer finds its own finding fixed, the review says so and it no longer counts. Its thread stays open on GitHub,
  which doesn't let the bot close it with the few rights it has: a person may close it.
- A thread resolved by an App settles nothing. An agent must not resolve one under a person's account.

Ask for a re-review with a comment that begins with `@agentrun-reviewer`. The check is green only when nothing is open. "Not
reviewed" is red and means that nobody has looked at this commit; ask again. The check is never an approval.

## How it runs

`rereview.yml` runs `rereview.py` as it is on the default branch. It packs the pull request's code as plain text files, starts
one run of the agent in `agent.json` on AgentRun, and writes the review and the check. The code is never run. The files
sent are deleted when the review ends; the run keeps its own copy, which goes when the clean-up deletes the run. The agent has a shell that only reads. If the workspace holds no agent that is word for
word the one in `agent.json`, nothing starts. At most two reviews run at once and the rest wait; at the day's limit of runs
or dollars the review says so on the pull request.

`rereview-cleanup.yml` deletes the runs after a day. Runs that failed, and those named in `REREVIEW_KEEP`, stay seven days.
`rereview-setup.yml` makes the agent, by hand, once.

## Setting it up

1. An AgentRun workspace of its own, with money paid in and no automatic top-up. Its balance is the last limit.
2. `bash setup.sh`, as an admin of the repository. It asks for the keys, shows none of them,
   makes the three environments for the default branch alone, makes the agent and asks whether to switch the reviewer on:

| Environment | Secrets | The key's rights |
|---|---|---|
| `rereview` | `REREVIEW_AGENTRUN_KEY` | `runs:read`, `runs:write`, `agents:read` |
| `rereview-cleanup` | `REREVIEW_CLEANUP_KEY` | `agents:write`, `runs:read`; its owner is an admin |
| `rereview-setup`, a person approves each use | `REREVIEW_SETUP_KEY` | `agentrun:deploy`; deleted after its one use |

It sets the variables `REREVIEW_ON` and `REREVIEW_CLEANUP`.

The review and the check are written with the job's own GitHub token (contents read, pull requests write, checks write), so
they come from `github-actions`. Another workflow of this repository can write under that name too. What the reviewer
believes of its own earlier work is therefore signed with the key in `rereview`, which only the default branch may use: each
finding as it wrote it, with its place; and in a review's last line the commit it read, when, what is settled and which
findings are open. Nothing is read out of the words above that line. What the other reviewer has read is taken from the last
line of its one summary, in its own form and its own versions, and only when that commit is one of this pull request.
Without a run the check is green only when the reviewer itself has read the pull request before and nothing of it has
changed since. Every review says from which commit on the reviewer has read the pull request; a 5/5 speaks for that part
alone. A thread or a review under this name without a good signature counts for nothing, and the review says how many there
are. A finding that was open and is now deleted or rewritten is said to be missing, and the review is never 5/5 then. With a
new key the reviewer no longer knows its earlier findings. The signature does not stop another workflow from writing a
review or a check that looks like one of these to a person, so the check is no approval; before it is ever required, the
reviewer needs an App of its own.

To switch it off, set `REREVIEW_ON` to anything else.
