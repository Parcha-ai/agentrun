---
packages: @parcha/agentrun-serve
kind: feature
---
Behind serve's model gateway (`AGENT_MODEL_BASE_URL`), `claude-agent` runs any model the run names as the gateway's, `agent-model/<id>`, not only a Claude one: a GPT or Gemini model, or a namespaced one such as `agent-model/fireworks/kimi-k3`, is sent to the gateway's `/v1/messages` as the gateway's own string, and the gateway translates it. Its tool calls go through unchanged. Its default is still the gateway's Claude model, and outside a gateway it still runs Anthropic's models only, with the same refusal.
