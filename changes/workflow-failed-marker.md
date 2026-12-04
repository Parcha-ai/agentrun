---
packages: @parcha/agentrun-serve
kind: feature
---
A failed workflow run's `run_failed` error carries `details.reason: "workflow_failed"`: its message is the workflow's own words (the nodes that completed, the node it failed at), not a model's or a provider's. A host that keeps provider text from its users can show these. An agentic run's `run_failed` carries no such reason.
