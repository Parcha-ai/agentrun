---
packages: @parcha/agentrun-serve
kind: fix
---
A Pi request to a Claude model that thinks by itself, stopped before it streamed, counts what the model can have thought unseen while the request was open: at most 3,000 tokens for each second, and never more than the request was held for.
