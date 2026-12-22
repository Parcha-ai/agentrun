---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
A runner's shutdown keeps the run's computer for the next claim, as a park does: the next runner takes the same sandbox or desktop back with what runs on it (a dev server, a build, a test suite), instead of a new one. A computer only that runner reaches (a Docker sandbox on its engine) still goes as before.
- A run held for clients (a Codex or Claude Code TUI attached) is handed back at once when its runner closes, never drained to the drain's bound: its clients reconnect to the next claim, and a turn in flight is resumed there. A stop or cancel sent just before the close ends it instead.
- A Codex TUI attached after its claim took the kept computer back, or got a new one in place of an earlier claim's, is told so once, as a warning on its thread.
- A claim the run moved past before it took the kept computer back stops there: it makes no computer and lets none go, so the kept one stays for the newest claim.
- A claim that cannot read or take the kept computer's record lets no earlier claim's computer go, so a later claim can still take it back.
- A computer the run's pull request was checked out inside (a region with no serverless exec) is let go at a shutdown instead, so the next claim checks it out again on a new one.
- A Codex run's command under way at a runner's shutdown keeps its output: a stop signal the platform sends every process of the runner's container no longer ends Codex's app-server while the runner drains (Linux with GNU env).
- A message steered into a Codex run just before its runner is replaced is recorded as taken by the next one, so the run no longer reads as working for good.
