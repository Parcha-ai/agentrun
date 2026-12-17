---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
The shadow `page_guard_read` log line names the page check's outcome `guard_error` (`none`, `aborted` or the decider's code) instead of `error`. A read whose check ran logged `error=none`, which serve's log export turned into an `agentrun.error` attribute, so every browser read counted as a logged failure in an alert that matches that attribute. A query or alert that read `error` on `page_guard_read` reads `guard_error`.
