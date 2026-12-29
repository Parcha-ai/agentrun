---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
A Codex run that ends because its model's service refused every try or broke off its answer now says so as the cause of its end. It no longer reads as a fault of the harness.
