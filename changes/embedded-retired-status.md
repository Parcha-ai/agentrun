---
packages: @parcha/agentrun-serve
kind: fix
---
A workspace backend checking a revoked embedded device still receives 404. It can now distinguish its own retired reservation from an unused one through `error.details.reason` and stop offering a pairing code that cannot work.
