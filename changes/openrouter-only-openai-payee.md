---
packages: @parcha/agentrun-serve
kind: fix
---
On a server whose only model key is OpenRouter's, a run on an OpenAI model named by its bare id (codex's and opencode's default, `openai/gpt-6.1-terra`) is now pinned at its start as OpenRouter's own id (`openrouter/openai/<id>`), since OpenRouter is the one paid for it. The request sent is byte for byte the same. Its usage line now reads `provider` and `charged_by` `openrouter` instead of `openai`, and a run's `rates` and allowances are keyed on OpenRouter. The per-token price is OpenRouter's catalog entry for the model, which is the same as OpenAI's for every model both list except `gpt-5.6-sol`, which OpenRouter lists higher. A model OpenRouter's catalog doesn't list keeps its bare id, as before. A server with an OpenAI key, or with AgentRun's model gateway, is unchanged.
