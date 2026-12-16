---
packages: @parcha/agentrun-serve
kind: fix
---
A run's log lines are now marked as the run's on its runner's log. Each line a run in its own process posts (its own and its harness's) is written as `run <id> wrote: <line>`, and its log record is the run's: a `run=` field inside the line no longer decides which run's trace the record lands in. A log record whose writer names its run now always takes that run, ahead of any `run=` field the line holds.

What the run's process writes to its stdout and stderr now goes the same way. The runner reads both as lines and writes each one as `run <id> wrote on stdout: <line>` or `run <id> wrote on stderr: <line>`, cut, shown in part and escaped as a posted line is, with the run's log record. An empty line is left out, a line ending in `\r\n` ends at its `\r`, and only the first 65,536 characters of a longer line are kept; its note gives the whole line's size. While the runner's stderr is a pipe or terminal holding 4 MiB of lines not yet written, the runner stops reading the run's stdout and stderr until it drains, so those lines wait in the run's own pipes.
