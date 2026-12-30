---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: fix
---
A sub-agent can't use the tools `wake` and `team`: only the run's main agent sets, lists or stops the run's wakes and starts, writes to or stops other runs. The sub-agent is told to say in its answer what is needed. On Pi a `subagent` call that names one of the two is refused.
