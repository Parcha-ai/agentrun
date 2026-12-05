---
packages: @parcha/agentrun-serve
kind: fix
---
Behind serve's model gateway, a model id with a namespace after the gateway's prefix, such as `agent-model/fireworks/kimi-k3`, is now priced from pi-ai's catalog as that vendor's model, the same way the bare `agent-model/kimi-k3` already was. Before, it had no price. A capped run on it was refused with "has no price here, so a run's spend cap cannot be kept on it", and without a cap its cost read as unknown. An id the catalog does not list still has no price.
