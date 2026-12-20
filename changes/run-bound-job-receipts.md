---
packages: @parcha/agentrun-serve
kind: fix
---

A run whose stored cost is an upper bound now prices its job's tool charges by one rule on every read. When a receipt acknowledged a different amount than the runner reported, the job's charge keeps the acknowledged amount unless one of the job's own paid calls has no price but the runner's. Before, a paid call with no price in a learning turn moved the job's charges to the runner's amounts when the bound was checked, so the exact bill could differ from `cost.tools_usd`. A learning turn's call with no other price still takes the runner's amount.
