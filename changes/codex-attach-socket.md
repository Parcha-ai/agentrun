---
packages: @parcha/agentrun-harness-codex
kind: feature
---
Experimental: a person's own Codex TUI (`codex --remote`) can join a run's live Codex session. With the new `attach` option, the harness starts app-server on a unix socket in the session's Codex home instead of stdio. It reports the socket through `attach.opened`, and while `attach.attached()` holds it keeps Codex running between turns, waiting for the next message rather than letting Codex exit. Once the TUI is gone, the drive ends as before and `attach.closed` fires. The TUI shares the thread: it sees the history and every turn, including turns sent through the run. Tool calls are still answered only by the run. With `attach` set, each `turnEnd` resolves at that turn's end rather than at the end of the drive. Without `attach`, nothing changes.
