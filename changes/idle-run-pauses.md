---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
A Codex or Claude Code run held for an open terminal no longer keeps its runner slot while nothing happens. After 10
minutes with no turn, command or message it pauses: the slot is freed, its box is kept as for any pause, and it still reads
`working`/`idle`, with `idle_paused: true` and no `claim` (the run lists, the light one included, say `idle_paused` too). A plain read never
wakes it. A host that ends a run no runner holds must read `idle_paused`
first. A message wakes it, a trigger's included, and so does a turn typed in the terminal (or Enter, for the Codex TUI,
which closes while paused and reopens in the same pane). A run queued behind others now says so (`waiting` on
`GET /runs/{id}`). A run whose agent uses `checkout: pull_request` does not pause.
