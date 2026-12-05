---
packages: @parcha/agentrun-serve
kind: fix
---
A model named on the gateway's own provider (`agent-model/<id>`, the form capabilities' `models.default` gives) no longer counts `agent-model` as the model's vendor. With `AGENT_MODEL_GATEWAY_IDS=bare`, choosing that model recorded `agent-model` as its named provider, so `gatewayWire` read a non-Anthropic vendor and registered a Claude model on the Responses API: a pi run on it reached the gateway through the Responses translation and read no prompt cache. Its wire and price are now read from the id, as `AGENT_MODEL`'s are, so a Claude model goes on Anthropic's Messages API. A model named on a vendor's provider (`anthropic/<id>`, `openai/<id>`) is unchanged.
