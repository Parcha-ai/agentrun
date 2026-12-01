---
packages: @parcha/agentrun-serve
kind: fix
---
A capped claude-agent run on an `agent-model/<id>` the catalog does not list is now refused at launch with "has no price here", as pi and codex runs already were. With `ANTHROPIC_BASE_URL` naming the model gateway, claude-agent's requests go to the gateway and are priced as the gateway's, but the launch check used to skip them, so such a run started, showed `cost.usd` null and could not be held by `max_cost_usd`. Listed ids are unchanged: `agent-model/<id>` is priced by the catalog entry its bare id hits on every harness.
