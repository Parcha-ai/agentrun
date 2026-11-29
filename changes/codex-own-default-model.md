---
packages: @parcha/agentrun-serve
kind: feature
---
`AGENT_MODEL_CODEX` names codex's own default model. Codex runs only the models its catalog lists, so behind a gateway whose `AGENT_MODEL` is a Claude model, a codex agent that named no model was sent that Claude id and failed. With `AGENT_MODEL_CODEX` set, such an agent runs on it, and capabilities name it as codex's `default_model`. Existing codex agents need no edit. Other harnesses keep `AGENT_MODEL`. The id goes to the gateway as configured, even with `AGENT_MODEL_GATEWAY_IDS=bare`, and `AGENT_MODEL_CODEX_PRICE` prices it; without that variable it is priced as `AGENT_MODEL` is. A ChatGPT sign-in is not offered to codex when `AGENT_MODEL_CODEX` names a model it runs. Unset, nothing changes.
