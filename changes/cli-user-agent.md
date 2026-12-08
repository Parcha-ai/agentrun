---
packages: @parcha/agentrun
kind: fix
---
CLI requests to the AgentRun API send `agentrun-cli/<version>` as their default User-Agent. An explicit `agentrun api --header` value still takes precedence.
