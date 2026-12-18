---
packages: @parcha/agentrun-serve
kind: fix
---
pi no longer lets a conversation grow past the input size where its model's price rises. A model whose catalog entry prices input higher past some size (Claude Haiku 5.5 past 100,000 tokens, qwen3-coder-flash past 32,000, Seed 2.0 past 128,000) now has its context window held under that size on every route pi takes: OpenRouter and other translated providers, Anthropic's own API, and the model gateway. pi compacts at the tier, so no request of a long conversation pays the higher rate. Before, these models compacted at the 200,000-token stand-in (128,000 on the gateway) and paid the long-context rate on every request in between. This is the rule the gateway already applied to gpt-6.1 and gpt-6.2 at 272,000. No window goes up, and a route billed to a ChatGPT plan, which carries no price, is unchanged. Each tool result is held to its share of the same window.
