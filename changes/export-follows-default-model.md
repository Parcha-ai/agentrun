---
packages: @parcha/agentrun-serve
kind: fix
---
An exported agent that names no model no longer comes back pinned to one. `GET /v2/agents/{id}/package` used to write `model: { tier: balanced }` for such an agent, and an apply on a server holding a model key turned that tier into the model it had for it. The export now writes `model` only where the agent names a model or tier models, or the template it came from named a tier; an agent with neither exports with no `model`, so the target's apply leaves it on that server's default model, read at each run. This changes the export format: `agent.md` no longer always names the model.
