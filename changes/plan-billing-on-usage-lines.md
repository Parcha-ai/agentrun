---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-client
kind: fix
---
Run usage and live usage mark subscription tokens with `billing: "plan"`, `billable: false` and zero host cost. Key-paid requests stay on separate lines even for the same model. Claude token logins now start with the pinned SDK's refresh marker. Tests can point a host login at a loopback fake under Node's test runner. Production refuses the override.
