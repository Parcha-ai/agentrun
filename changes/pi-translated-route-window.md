---
packages: @parcha/agentrun-serve
kind: fix
---
pi on a model the route translates (OpenRouter's, and any provider that speaks neither Messages nor Responses) now sizes and compacts each conversation against the model's own context window. Before, the route named none, so pi took a 200,000-token stand-in for every such model. OpenRouter's gpt-6.1 and gpt-6.2 now take 272,000 tokens, their window under the first price tier, as they do on the gateway. A model whose own window is smaller (DeepSeek V3.2's 163,840) is no longer sent requests longer than it takes. Every other model stays at 200,000, and each tool result is held to its share of the same window.
