---
packages: @parcha/agentrun-serve
kind: fix
---
The console rounds a cost or a share of the spend cap it says as "at most" up, so the figure is never below the bound ($0.2349 reads "at most $0.24").
