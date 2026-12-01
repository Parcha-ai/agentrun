---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A failed code-mode host start ends the turn failed instead of completed. When Codex cannot hand a code-mode model's `exec` script to `codex-code-mode-host` (the host turned off, or not started: not there, exited at start, answered another protocol, never answered), it answers the `exec` itself and ended the turn completed, with no tool run. The adapter reads that answer (Codex's own words, kept in `CODE_MODE_HOST_FAILURES` and checked against the pinned binary), stops the turn, and ends it failed, naming `codex-code-mode-host` and Codex's reason, so the run fails with it. An `exec` whose nested call ran is not a failed start, and its turn is left as Codex ended it.
