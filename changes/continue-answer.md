---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
When a model reaches its output limit, the runner can ask it to continue twice and join the answer. Each request uses the remaining budget. A spend cut still stops the run, including above 32,000 tokens.
