---
packages: @parcha/agentrun-serve
kind: fix
---
On a server that reaches its models through a gateway, installing a template whose tier's model is the harness's own default (`AGENT_MODEL_PI` on pi, say `particle-1`, or `AGENT_MODEL_CODEX` on codex) no longer warns that the agent runs on another model: an agent that names no model runs on that default, which is the model the template asked for. Where the tier's model is not that default, the `model` warning now names the model the agent runs on, in plain words: "The template's fast model, gpt-6-mini, can't be set on an agent here, so the agent runs on gpt-6-luna."
