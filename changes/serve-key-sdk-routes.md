---
packages: @parcha/agentrun-serve
kind: fix
---
AgentRun groups tool and harness key settings and SDK run handling in dedicated route modules with no change in behaviour. Retried SDK starts still return the pinned receipt after a model key changes.
