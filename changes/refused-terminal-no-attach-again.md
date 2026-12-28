---
packages: @parcha/agentrun
kind: fix
---
When the server closes a terminal's connection with a refusal (close code 1008, 4401 or 4403), `agentrun claude`, `agentrun grok`, `agentrun muse` and `agentrun pi` print the reason alone, as `agentrun codex` does, without a command to attach again that would be refused.
