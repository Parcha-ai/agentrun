---
packages: @parcha/agentrun-serve
kind: fix
---
Runs now go to the runner with the most room, and equal runners split them evenly. Before, each runner polled exactly 1 s after its last poll ended, so runners started at different times kept the same order, and the runner behind the widest gap claimed most runs (4 equal runners split 26 runs 16/7/2/1), so one runner could fill to its memory gate while others sat idle. A woken runner (a run queued on its store, Postgres `NOTIFY`) claimed by being first to reach the database, however many runs it already held. Now each poll waits a random 0.5 to 1.5 s, plus up to 0.5 s more as the runner fills, and a woken runner waits 50 ms for each run it holds of 4 loops (`RUNNER_WAKE_SPREAD_MS` 200 ms times its share of loops or memory held, plus up to 25 ms at random). This adds no store call. An idle runner claims a queued run at most 25 ms later than before, and a runner holding k of its 4 loops about 50·k ms later.
