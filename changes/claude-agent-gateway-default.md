---
packages: @parcha/agentrun-serve
kind: feature
---
Behind serve's model gateway (`AGENT_MODEL_BASE_URL`), with no Anthropic or OpenRouter key of the server's own, claude-agent now runs on the gateway's model when that model is a Claude model the gateway takes on Anthropic's Messages API: `default_model` reads `agent-model/<AGENT_MODEL>` (for example `agent-model/claude-sonnet-5-5`), a save names no model blocker, and each turn goes to `<gateway>/v1/messages` with the run's own gateway key (`model_key`) as a bearer token, booked at the catalog's price and held to the agent's spend cap, as pi's and codex's runs are there. Before, a hosted server refused every claude-agent run as needing `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY`. A refused key there is named as the gateway's, never `ANTHROPIC_API_KEY`. Outside the gateway, behind one whose model is not Claude's, or with an Anthropic key held, nothing changes.
