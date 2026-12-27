---
packages: @parcha/agentrun-harness-acp
kind: fix
---

A coding agent that ends by itself right after its first answer is told as any other early end ("stopped by itself before it could start"), and the next message goes on. Before, the run could end saying that its command runs another program.
