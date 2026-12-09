---
packages: @parcha/agentrun-serve
kind: fix
---
A pane on a workspace's disk reads every agent's workspace at `/ws`, so it now cuts every granted 1Password value from its views, whichever agent it is granted to. Before, a value one agent's command saved in its workspace showed unmasked in another agent's pane. Its commands are still given only the keys granted to its own agent.
