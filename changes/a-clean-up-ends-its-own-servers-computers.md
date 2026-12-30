---
packages: @parcha/agentrun-serve
kind: fix
---
A server's clean-up ends only computers that carry its own ID. On a provider account that several servers share, a run's computer of another server, or one that doesn't say whose it is, is left whatever its deadline. The log counts those past it (`computers_left`, `computers_without_server`), so that an operator can end the ones whose server is gone.
