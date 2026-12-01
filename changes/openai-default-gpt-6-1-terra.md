---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: breaking
---
The default OpenAI model is gpt-6.1-terra: on OpenAI's key, on OpenRouter's (for pi, codex and opencode), on a ChatGPT plan that lists it, and as the Codex adapter's own default. It was gpt-6.1-sol, and the Codex adapter's was openai/gpt-6-luna. The OpenAI models offered to pick are gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-terra, gpt-6.1-sol and gpt-6-luna, in that order. A host that relied on the OpenAI default names its model to keep it (`AGENT_MODEL=openai/gpt-6.1-sol`, or the revision's `model`).
