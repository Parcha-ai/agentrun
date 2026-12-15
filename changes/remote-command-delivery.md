---
packages: @parcha/agentrun-serve
kind: fix
---
Remote connector delivery refuses an expired lease at the cutoff. A requesting run keeps a renewed lease or receives a completion that won the expiry race. Revocation cancels commands that remain pending after a concurrent update.
