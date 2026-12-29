---
packages: @parcha/agentrun-serve
kind: fix
---
A follow-up message on an ended run no longer starts a sandbox at the claim when the run's earlier turn used one; it starts a sandbox lazily only if the follow-up's answer runs a tool that needs one. A follow-up's own turn cut mid-turn and resumed still starts its sandbox at the claim.
