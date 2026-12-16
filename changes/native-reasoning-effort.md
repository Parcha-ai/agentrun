---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: fix
---
Run effort controls native reasoning only and adds no prompt instructions. The Console lists supported choices for each harness and model, including `xhigh` and `max` where available. Agentic runs and triggers keep accepting `low`, `medium` and `high`. The harness passes these requests through its native mapping even when the model omits the level from its choices. A harness that cannot take the level uses its default. Unsupported explicit `xhigh` or `max` returns HTTP 422. Omit `effort` to inherit the saved setting. An incompatible saved setting uses the harness default.
