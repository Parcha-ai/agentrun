---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A run whose host can still raise its cap (a `ceiling_usd` above `max_cost_usd`) is no longer sent a model request cut short to fit its cap. Before, a request whose whole ask did not fit what the cap left was sent with less output, and an answer that ran into that limit failed the run (`cap_cut`), even though its host would have raised the cap. Now such a request is refused for room with the figures of its whole ask, and the run parks for a raise (`spend_cap_reached`, `pending.kind` budget) that sends it whole. The same holds for the run's model key when its host grows the key with the cap. A run with no ceiling, or at its ceiling, is sent the request with less output as before.
