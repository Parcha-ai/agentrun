---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: breaking
---
A pane on a workspace disk reads only the disk's `desk/` and `repos/` at `/ws`: no longer other agents' workspaces or any run's files. `desk_write` writes `desk/` and the agent's own `AGENTS.md`, nothing else in its folder. A computer made before the upgrade keeps the whole disk at `/ws` until it is released, and is not adopted again.
