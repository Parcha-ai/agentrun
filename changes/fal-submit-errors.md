---
packages: @parcha/agentrun-serve
kind: fix
---
The built-in `fal` tool answers a submit the model gateway (or fal) does not take in words a user can act on. Before, a model the operator prices but the gateway does not route came back as a bare "the gateway answered 404: Not Found". Now a 403 or 404 says the model is not served on this route (on the gateway: the operator's `AGENT_FAL_PRICES` names a model the gateway does not route; direct: check its id on fal.ai/models) and names this agent's other fal models this server sends. Every refused submit says whether it was charged: nothing for a 4xx, its price for a 408 or 5xx, where the job may have been made. A gateway answer that carries LiteLLM's `x-litellm-call-id` has it named, so an operator can find the request in the gateway's spend log. A model the operator does not price is still refused unsent, and the refusal now also names the agent's models it does price.
