---
packages: @parcha/agentrun-serve
kind: fix
---

A run whose stored cost is an upper bound now prices its job's tool charges by one rule on every read. When a receipt acknowledged a different amount than the runner reported, the job's charge keeps the acknowledged amount unless one of the job's own paid calls has no price but the runner's. When only a learning turn has a paid call with no price, every learning receipt with a disagreement takes the runner's amount, and the job's charges keep theirs. The earlier disagreement between the exact bill and `cost.tools_usd` was reachable only through a direct read with a stored bound; no served read showed it.
