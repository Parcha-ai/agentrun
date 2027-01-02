# Re-review

**Only a person resolves a thread to settle a finding. An agent answers in the thread and leaves it open.**

- A thread resolved by a person with write access counts as settled. The review says how many there were and which.
- An answer in the thread goes to the reviewer at the next re-review, as a claim to check in the code. The reviewer may take
  the finding back, with its reason in the review. It never takes back a P0: that needs a mend or a person.
- A P2 may be left as it is for a reason, given in its thread. The reviewer takes it back when the code bears the reason out and
  leaving the fault can lose or leak nothing, charge nobody wrongly and let nothing past a check or a permission. Otherwise the finding stays open and the review says what the reason leaves out.
- When the reviewer finds its own finding fixed, the review says so and it no longer counts. Its thread stays open on GitHub,
  which doesn't let the bot close it with the few rights it has: a person may close it.
- A thread resolved by an App settles nothing. An agent must not resolve one under a person's account.

Ask for a re-review with a comment that begins with `@agentrun-reviewer`. The check is green only when no finding is open. "Not
reviewed" is red and means that nobody has looked at this commit; ask again. The check is never an approval.

The score follows the gravest finding open, new or old: 1 for a P0, 2 for a P1, 4 for a P2, 5 for none, and 4 at most while an earlier finding is missing.
An ask for a commit that is already read gets one comment that says so, once for each commit, and starts no run and changes no check.

## What it reads first

A re-review settles what was open, then looks at what the push changed.

- The findings still open, its own and the other reviewer's.
- Open threads that others began: a person who can write here, as GitHub says when asked about that person, or an App whose
  account number is in `SPEAKING_APPS` in `rereview.py`. That list is empty.
  Answers in such a thread are held to the same rule. A comment that somebody other than its author has edited, or of which
  GitHub does not say, is not read. The review says how many comments were not read. It takes the newest 20 threads, fewer when
  more than 10 findings are open (30 together, the findings first), and says how many more there are. It lists each as addressed or not, with the place. They change no score, cannot be taken back, and
  the reviewer never resolves them: a person does, and a resolved one is not read again. The check can be green with one not
  addressed.
- The other reviewer's summary, the last version that reviewer wrote itself, at most 6,000 characters, without links,
  pictures and prompts. A fault that stands only there becomes a finding if the code still has it.

A new comment or answer in one of these threads lets the same commit be asked for again, and so does a new thread of the other
reviewer. A new thread of this reviewer's own does not.

## Folders read only where they changed

`ONLY_IF_CHANGED` names folders, one a line. It is empty by default, and then everything is sent. It is set under `env` in
`rereview.yml`, like the other settings there:

```yaml
  ONLY_IF_CHANGED: |
    vendor
    assets/data
```

A file under one of them that the pull request does not change is not in `all.*.txt`: `index.txt` names it and says it was
left out, and the reviewer is not given it. A file the pull request changes goes along whole, as everywhere, and such a pull
request is reviewed like any other. So does a file that an open finding or open comment stands at, changed or not, but none of
its neighbours: without its text nobody could see whether it is mended. A binary file or one over 1 MB is never in
`all.*.txt`. When files were left out, the reviewer is told under which folders, and the review says that they were not looked
at.

`LEAVE_OUT`, folders apart by blanks, comes before all of this: a file in one of them is never given, whoever names it. A
finding or comment that stands at such a file stays open whatever the reviewer says of it, and the review says that the file
was not given. Only a person settles it, by resolving its thread. A pull request that changes such a file is not reviewed.

A folder is a path from the repository's root and matches by whole names: `a/test` takes nothing of `a/tests`. One that is
not there changes nothing. With one that is absolute or has `..`, nothing starts.

## After a change of the base branch

Changed by hand, or by GitHub when the branch below was merged: the next review asked for reads the whole pull request against
the new base, not only the last push, and says so. The same holds for a base changed and changed back, and up to half an hour
after the change. What was open stays open and what was settled stays settled, also from reviews against the earlier base. The
size limit counts the whole change then, and the check is never green without a run. A change of the base starts nothing by
itself: the check from before stays on the commit until somebody asks.

## How it runs

`rereview.yml` runs `rereview.py` as it is on the default branch. It packs the pull request's code as plain text files, starts
one run of the agent in `agent.json` on AgentRun, and writes the review and the check. The code is never run. The files
sent are deleted when the review ends; the run keeps its own copy, which goes when the
clean-up deletes the run and stays where the clean-up is off. The agent has a shell that only reads. With EGRESS none, nothing starts where the server doesn't offer it.
If the workspace holds no
agent that is word for word the one in `agent.json`, nothing starts. At most two reviews run at once and the rest wait.
There is no limit for a day; `DAY_RUNS` and `DAY_USD` in the workflow set one, and at it the review says so on the pull request.
An App gets at most three reviews of one commit, those that failed among them, a person as many as they ask for. After a rebase the review goes on from what
the reviewer read last, or the other reviewer when GitHub's record says that commit was the branch's head or under it.
A file that the base branch changed and the branch kept as it was is read again, after a merge or a rebase: the pull request may undo that change.

`rereview-cleanup.yml` deletes the runs after a day while `REREVIEW_CLEANUP` is `on`. It is for a workspace of the reviewer's
own: at the first run that is not the reviewer's it stops and deletes nothing. Runs that failed, and those named
in `REREVIEW_KEEP`, stay seven days.
`rereview-setup.yml` makes the agent, by hand, once.

## Setting it up

The key opens the whole workspace, not the reviewer's agent alone. So the workspace holds nothing private, is connected to no
repository, and adds nothing to its agents: no instructions, skills, connections, memory or shared disk.

**In a workspace shared with other work**, one key is enough, `REREVIEW_AGENTRUN_KEY` in the environment `rereview`. Make
the agent once with a key of your own that has `agentrun:deploy`: put it in the variable `AGENTRUN_API_KEY`, set
`AGENTRUN_BASE_URL=https://api.agentrun.ai/v2`, and run `python3 -I .github/rereview/setup_agent.py`. Open the environment to
the default branch alone before the reviewer's key goes in, leave `REREVIEW_CLEANUP` off, and set `REREVIEW_ON` to `on`. The
clean-up key could delete the others' runs, so it is not made. If the workspace tops itself up, its balance is no limit. What
holds is the most for one review. Two at once is a rule each review checks before it starts, so reviews that look in the same
moment can pass it together; `DAY_USD` limits a day in the same way.

**In a workspace of its own**, with money paid in and no automatic top-up, its balance is the last limit. Run `bash setup.sh` as
an admin of the repository. It asks for the keys, shows none of them, makes the three environments for the default branch alone,
makes the agent and asks whether to switch the reviewer on:

| Environment | Secrets | The key's rights |
|---|---|---|
| `rereview` | `REREVIEW_AGENTRUN_KEY` | `runs:read`, `runs:write`, `agents:read` |
| `rereview-cleanup` | `REREVIEW_CLEANUP_KEY` | `agents:write`, `runs:read`; its owner is an admin |
| `rereview-setup`, a person approves each use | `REREVIEW_SETUP_KEY` | `agentrun:deploy`; deleted after its one use |

It sets the variables `REREVIEW_ON` and `REREVIEW_CLEANUP`.

The review and the check are written with the job's own GitHub token (contents read, pull requests write, checks write), so
they come from `github-actions`. What the reviewer believes of its own earlier work is therefore signed with the key in
`rereview`, which only the default branch may use: each finding as it wrote it, with its place; and in a review's last line
the commit it read, when, what is settled and which findings are open. Nothing is read out of the words above that line.
What the other reviewer has read is taken from the last line of its one summary, in its own form and its own versions, and
only when that commit is one of this pull request. Without a run the check is green only when the reviewer itself has read
the pull request before and nothing of it has changed since. Every review says from which commit on the reviewer has read
the pull request, or that it has read all of it against the present base; a 5/5 speaks for that part alone. A thread or a
review under this name without a good signature counts for
nothing, and the review says how many there are. A finding that was open and is now deleted or rewritten is said to be
missing, and the review is never 5/5 then. With a new key the reviewer no longer knows its earlier findings. The check is no
approval; before it is ever required, the reviewer needs an App of its own.

To switch it off, set `REREVIEW_ON` to anything else.
