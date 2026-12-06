---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose container runs out of memory no longer loses every run it holds to the kernel's OOM kill. The kernel takes the process with the most memory, and a runner holds more than any one process of its runs, so it was the runner the kernel took, and every run on it ended with it (claude-agent at 7 runs in a 2 GB container). Now:

- Each run's process scores 500 higher for the OOM kill than its runner (`oom_score_adj`, at most 1000), set at its spawn and again at its first line, and every process it starts (its harness's CLI, its tools, a jailed script) inherits it. The kernel takes a process of a run, and that run ends in the machine's words ("ended by the platform: this run's machine ran out of memory ..."), for good. A run can lower its score back to its runner's, never below it. Where a run's process starts non-dumpable (the image's node, which its user can't read) neither it nor the runner can write its score; the runner says so once on its log, and there, as in a container whose OOM kill takes every process at once, the faster end below is what keeps it.
- The runner reads its container's memory for the end at 92% every 250 ms from 75% of the limit (every 5 s below), and at once when the kernel reports a charge that reached the limit or an OOM kill (`memory.events`). Once the reads after an end show its memory freed, the next end can follow at once instead of a minute later.
- A run claimed reserves its weight against what the container holds for a minute while it starts, so a burst of claims made before any of them grew no longer takes the container past 85% once they grow.
- The runner logs a `runner_oom` line at its start (its score, its runs' score, and whether the container's OOM kill takes every process at once, `memory.oom.group`, where no score saves the runner; also on its `Runner <name> memory:` line), and a `runner_oom_kill` line for each OOM kill the kernel reports.
