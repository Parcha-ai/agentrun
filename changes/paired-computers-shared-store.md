---
packages: @parcha/agentrun-serve
kind: feature
---
Servers that share one store (`AGENTRUN_SHARED_STORE=1`) can reserve paired computers (`AGENTRUN_EMBEDDED_GRANT`, `AGENTRUN_EMBEDDED_GRANTS`): a computer connected to one of them is online on all, a run on it can start through any, and removing it through one closes its connection on another. A start with both was refused before.
