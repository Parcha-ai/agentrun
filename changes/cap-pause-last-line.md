---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` and `agentrun codex` no longer say a run ended when it was stopped at its cap between two turns. The last line now says the run is paused at its cap, with the command that raises the cap and the one that attaches again, and the exit code is 1.
