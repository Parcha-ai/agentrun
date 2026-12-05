---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`): a pane's `web_fetch` (Codex, pi) now reads the part of a page that `offset` and `max_chars` ask for, as a headless run's `web_fetch` does. Before, a call that gave either one failed at once with `web.fetch: offset is now { part: { offset, maxChars } }` and no status, so a pane could read only a page's start.
