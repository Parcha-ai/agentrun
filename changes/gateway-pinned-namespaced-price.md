---
packages: @parcha/agentrun-serve
kind: fix
---
A run on a namespaced gateway model such as `agent-model/fireworks/kimi-k3` now has its requests priced while it runs. Before, the run was admitted under its spend cap, but its model requests were booked at no known price once its harness resolved the run's pinned model, as claude-agent does. The run's cost read as unknown and the cap held nothing for them. Its pin is now priced the same way the ref that chose it is, and an id the catalog does not list still has no price.
