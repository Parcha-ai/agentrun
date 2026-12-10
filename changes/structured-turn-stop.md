---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
A stopped turn now records whether it reached a dollar or request limit, so current runs never infer a budget decision from refusal wording.
