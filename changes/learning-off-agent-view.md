---
packages: @parcha/agentrun-serve
kind: feature
---
An agent's view says whether it learns here. For an agentic agent that asks to learn, `GET /v2/agents` and `GET /v2/agents/{agent_id}` carry `learning: {on: true, pending}` with the server's learning on, and `learning: {on: false, reason: "learning_off", message}` with it off (`--learning off`, `AGENTRUN_SERVE_LEARNING`), the message the save warning's words; before, an agent saved with `learning: true` on a server whose learning is off read back exactly as one that learns. `definition.learning` stays as saved. `pending` is left out when the count can't be read. An agent that doesn't ask to learn still has no `learning`.
