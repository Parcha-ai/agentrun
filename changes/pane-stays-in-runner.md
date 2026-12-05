---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`): a pane run (`pane`: codex, pi, claude or agy) now stays in its runner's process, as the pane needs. Before, a server's runner started it in a process of its own, as it starts every run. A pane of an agent on Archil then failed about 3 s after its start, before its CLI came up, with "an agent's workspace is opened by its runner, never in a run's own process". A pane elsewhere could not hand over its session either, since a run's own process holds no seal key.
- A pane that fails is now said in the runner's log (`pane RUN: <CLI> failed: <why>`), not only on the run's row.
- `agentrun codex|pi|claude|agy` now says why a run that ended before its session came up failed: `Run RUN ended (failed) before its <CLI> session came up: <the run's error>`. Before, it said only that it ended.
