---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Antigravity asked for a model's answer again and again when it broke off before its end or held nothing. It is now asked five times at most, and then the run ends saying that the model service is not answering. When a later try comes whole, its answer alone is kept, and the part before it is shown as broken off. A new agent session is also told which earlier turns ended unfinished, for every agent of this package.
