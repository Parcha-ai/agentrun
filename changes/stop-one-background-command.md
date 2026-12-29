---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: feature
---
In `agentrun claude`, `x` on a running background command in `/bashes` now stops that command, and only that one: the turn in flight goes on, and the agent is told a person stopped it. Before, the terminal answered that you had to ask the agent.
