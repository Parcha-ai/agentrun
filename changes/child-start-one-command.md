---
packages: @parcha/agentrun-computer
kind: fix
---
A computer on a child host (Daytona, E2B and the rest whose vendor agent is the machine's first process) starts faster. Closing `/tmp`'s session buses and starting init are now one command in the machine, not two, and a bus that stays open still starts nothing. On Daytona, an exit code the session listing hasn't shown yet is read again after 20 ms, with each pause doubling up to `pollMs`, where before it waited a fixed `pollMs` (1 s by default). A command whose exit was read also no longer waits for its session's removal.
