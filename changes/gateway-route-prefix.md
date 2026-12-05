---
packages: @parcha/agentrun-serve
kind: fix
---
Behind a model gateway (`AGENT_MODEL_BASE_URL`), codex and pi now send a model named `agent-model/<id>` as `<id>`, a namespaced one (`agent-model/fireworks/kimi-k3`) as `fireworks/kimi-k3`, whatever `AGENT_MODEL_GATEWAY_IDS` says, as claude-agent already did. Without `AGENT_MODEL_GATEWAY_IDS=bare` they sent the prefix along, and a gateway that takes ids whole (a LiteLLM proxy) refused every such model, the `default_model` `/v2/capabilities` advertises among them ("Invalid model name passed in model=agent-model/…"). Under `bare` nothing changes. A model the gateway's prices do not list is now named as the gateway is asked for it in both modes ("The model fireworks/not-a-catalog-model has no price here …"), as `bare` already named it.
