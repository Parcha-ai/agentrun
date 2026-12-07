---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`): a pane's `web_fetch` (Codex, pi) now reads the part of a page that `offset`, `max_chars` and `objective` ask for, as a headless run's `web_fetch` does. Before, a call that gave any of them failed at once, with no status: `web.fetch: offset is now { part: { offset, maxChars } }`, or `objective is now { find: objective }`. So a pane could read only a page's start, and a model that retried with an objective failed again.
