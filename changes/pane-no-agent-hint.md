---
packages: @parcha/agentrun
kind: fix
---
EXPERIMENTAL: `agentrun pi` and `agentrun codex` outside a GitHub checkout, with no `--agent`, on a server that has no agent `pi` (or `codex`), now say the next step after the server's `not_found`: run the command in a checkout whose origin is on GitHub (its agent is made then), or name an agent with `--agent AGENT_ID` (or `AGENTRUN_PI_AGENT` / `AGENTRUN_CODEX_AGENT`). An agent named with `--agent` that the server lacks is refused with the server's words alone, as before.
