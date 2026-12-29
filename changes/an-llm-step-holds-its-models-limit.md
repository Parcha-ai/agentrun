---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow's `llm` step that names no `maxTokens` is held against the run's cap at its model's listed output limit, and at 32,000 tokens for a model that lists none.
