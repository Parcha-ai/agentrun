---
packages: @parcha/agentrun-serve
kind: feature
---
A server token can send `operator_system` when starting a saved or inline agent. The runner puts this text first in the agent's system prompt. Check `features.operator_system` during a rollout. A runner below the supported release makes the field unavailable (503) unless it is a canary of the server's own build. Console keys and sessions receive 403 if they send it. Native sessions, pi subagents and learned workflow model nodes also receive the section.
