---
packages: @parcha/agentrun-serve
kind: fix
---
On Postgres, a stop of a waiting message and a take of it at the same moment go one after the other.
