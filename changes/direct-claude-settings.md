---
packages: @parcha/agentrun-serve
kind: fix
---

A Claude model on your own Anthropic key now runs with its own settings on pi. Its thinking level reaches the model, it
can answer up to its own output limit instead of 32,000 tokens, and its session keeps its real context window. Each
request can cost more: a capped run holds more for it, and a long conversation compacts later.
