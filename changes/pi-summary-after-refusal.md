---
packages: @parcha/agentrun-serve
kind: fix
---
After a request refused as too long, by the model or before it is sent, Pi summarises up to its last answer and goes on. Every other summary keeps the newest messages as before.
