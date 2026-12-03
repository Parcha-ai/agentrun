---
packages: @parcha/agentrun-serve
kind: fix
---
A codex, claude-agent or opencode request whose prompt (its input, cache reads and cache writes) is past one of its model's long-context tiers is priced at that tier, by pi-ai's own rule, as a pi run's request already was. It had been priced at the base rates whatever its size: a 300K-token gpt-6.1-terra prompt at $0.054 instead of $0.098, a 115K-token claude-haiku-5-5 prompt at a fifth of its price. On a gateway, that price is what a streamed answer is booked at, so the run's cost and its cap now count such a request at what it costs.
