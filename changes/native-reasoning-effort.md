---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: fix
---
Run effort controls native reasoning only and adds no prompt instructions. The Console lists supported choices for each harness and model, including `xhigh` and `max` where available. An unsupported explicit level returns HTTP 422. Omit `effort` to inherit the saved setting. An incompatible saved setting uses the harness default.
