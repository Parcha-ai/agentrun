---
packages: @parcha/agentrun-serve
kind: fix
---
A capped run now checks the matching Monid receipt when a usage-priced request may have run without reporting a cost. The runner books a confirmed charge once and preserves the original result. If it cannot verify the charge, the run still stops with the cost unknown.
