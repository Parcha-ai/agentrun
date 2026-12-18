---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
The `page_guard` log line for a page the guard could not judge names the outcome `guard_error` (`unavailable` with no page judge, `timeout`, or the decider's code) instead of `error`. With no page judge configured, every fetched or browsed page logged `error=unavailable`, which serve's log export turned into an `agentrun.error` attribute, so ordinary browsing counted as a logged failure in an alert that matches that attribute. A query or alert that read `error` on `page_guard` reads `guard_error`.
