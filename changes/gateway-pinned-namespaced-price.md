---
packages: @parcha/agentrun-serve
kind: fix
---
A run on a namespaced gateway model such as `agent-model/fireworks/kimi-k3` now has its model requests priced as they are booked. Before, once the harness resolved the run's pinned model, as claude-agent does, the run's requests were booked at no known price, so its cost read as unknown (`unpriced`) until its charge settled. Its pin is now priced the same way as the ref that chose it, and an id the catalog does not list still has no price.
