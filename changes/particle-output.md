---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
Direct and gateway Particle-1 requests can use the remaining context for output. Gateway requests also fit the OpenRouter backup. Workflow `llm` calls on Particle still hold and ask for at most the tool’s 64,000 tokens by default. Pi reserves room for the prompt and its safety margin. A spend limit that reduces a request's output now reports `cap_cut` even above 32,000 tokens, so a runner can distinguish it from the provider's limit.
