---
packages: @parcha/agentrun-serve
kind: breaking
---
pi's default model is Particle-1 wherever a model key here reaches it: `particle/particle-1` on Particle's key, else `openrouter/particle-ai/particle-1` on OpenRouter's, ahead of Anthropic's and OpenAI's keys. It was the first key's model (`anthropic/claude-sonnet-5-5`, `openai/gpt-6.1-terra`, `particle/particle-1`, then `openrouter/openai/gpt-6.1-terra`). A workflow's model nodes run on pi and take the same default. The host's `AGENT_MODEL` still wins, behind a gateway too, and claude-agent, codex, opencode and the other harnesses keep their defaults. A host that relied on pi's old default names its model to keep it (`AGENT_MODEL=anthropic/claude-sonnet-5-5`, or the revision's `model`).
