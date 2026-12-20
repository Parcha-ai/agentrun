---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
`agentrun codex` cleans up after a refused attach and reads the server's refusal through an edge. An attached TUI no longer shows the runner's own folder.
- A refused attach (401 or 403 on the upgrade, or a refusal close after it) cancels the run the command started, with a task or without one, so nothing more runs or bills with nobody there. It then prints the refusal and exits 1. If the cancel fails, one line says so, with `agentrun runs cancel RUN_ID`. A run named with `--run` is never cancelled.
- A refusal body an edge re-framed as `Transfer-Encoding: chunked` (keeping the connection open) is de-chunked, so the server's message prints, not the plain line. A chunk that isn't one falls back to the plain line.
- The run's front shows the session's folder to clients as `/workspace`, the folder the run's tools see, wherever it is named: thread answers, lists, notifications and items. The TUI's header no longer shows the runner's internal scratch path. The session's own folder is unchanged.
