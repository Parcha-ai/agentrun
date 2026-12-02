---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
`AGENT_MODEL_PI` names pi's own default model, the way `AGENT_MODEL_CODEX` names codex's: a pi agent that names no model runs on it, priced by `AGENT_MODEL_PI_PRICE`, and capabilities list it as pi's `default_model`. claude-agent keeps `AGENT_MODEL` and codex keeps `AGENT_MODEL_CODEX`. Behind a gateway claude-agent runs any id, so setting `AGENT_MODEL` to a pi model would move claude-agent with it; set `AGENT_MODEL_PI` instead. Unset, pi runs on `AGENT_MODEL` as before. `agentrun service install --env` takes both names, and a separate runner is handed them with the server's other model settings.
