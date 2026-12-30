---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A request the gateway refuses before it reaches a model may be asked again after growing gaps, for about a minute. Model requests that come meanwhile wait their turn, and a stop ends the wait.
