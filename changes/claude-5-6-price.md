---
packages: @parcha/agentrun-serve
kind: feature
---
Claude Opus 5.6 (`claude-opus-5-6`) and Claude Sonnet 5.6 (`claude-sonnet-5-6`) are in serve's catalog at Anthropic's price, on Anthropic's provider, on OpenRouter (`anthropic/claude-opus-5.6`, `anthropic/claude-sonnet-5.6`) and through a model gateway, and the Model picker offers both beside Claude Opus 5.5 and Sonnet 5.5. pi-ai's catalog does not list them yet, so before this a run on either had no price: a run with a spend cap was refused with "has no price here, so a run's spend cap cannot be kept on it", and the cost of a run without one read as unknown.

Prices are USD per million tokens (input, output, cache reads, 5-minute cache writes): Opus 5.6 $4, $20, $0.20, $5, the same as Opus 5.5; Sonnet 5.6 $2, $10, $0.10, $2.50. Each has a 1M-token context and 128K tokens of output, and takes its 5.5 sibling's wire, adaptive thinking and thinking levels. OpenRouter had not listed either model on launch day: until it does, a run on OpenRouter's name for one is answered with no model.
