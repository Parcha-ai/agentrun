---
packages: @parcha/agentrun
kind: fix
---
When a run is stopped at its cap in the middle of a turn, `agentrun codex` now ends with the command that attaches again, under the one that raises the cap. Before, it gave the raise alone.
