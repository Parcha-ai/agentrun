---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow decision paid by the operator can no longer cancel out an unrelated tool charge when the next request checks the run cap or turn guard. Only the host's booking identifies the payment for that decision.
