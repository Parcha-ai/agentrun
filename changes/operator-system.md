---
packages: @parcha/agentrun-serve
kind: feature
---
A server token can send `operator_system` when starting a saved or inline agent. The runner puts this text first in the agent's system prompt. Check `features.operator_system` during a rollout. A different runner build makes the field unavailable (503), and console keys and sessions receive 403 if they send it.
