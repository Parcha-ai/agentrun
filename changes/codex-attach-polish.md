---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
`agentrun codex` cleans up after a refused attach and reads the server's refusal through an edge. An attached TUI no longer shows the runner's own folder.
- A refused attach cancels the run the command started, with a task or without one, so nothing more runs or bills with nobody there. It then prints the refusal and exits 1. A refusal is a 401 or 403 on the upgrade, or a refusal close that arrives before the session has sent its first message on that connection. If the cancel fails, one line says so, with `agentrun runs cancel RUN_ID`.
- Nothing is cancelled in these cases: a run named with `--run`; a run the server answered as existing; a refusal close later in a session (an attach in use losing access, or a recheck refused); and an answer that is no refusal (none, 429, 502, 503, or a 404 while the session comes up). A run that already ended says nothing of its cancel.
- A connection closed before any answer no longer waits out the 15 s timeout.
- A refusal body an edge re-framed as `Transfer-Encoding: chunked` (keeping the connection open) is de-chunked, so the server's message prints, not the plain line. A chunk that isn't one falls back to the plain line.
- The run's front shows the session's folder to clients as `/workspace`, the folder the run's tools see, in paths: the folder as a whole path, alone or followed by `/`, a closing quote or an escape, in thread answers, lists, notifications and items. The TUI's header no longer shows the runner's internal scratch path. This is cosmetic only: a path split or encoded, or a text element's byte range, is left as it is. The session's own folder, and what clients send it, are unchanged.
