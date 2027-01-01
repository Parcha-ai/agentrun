---
packages: @parcha/agentrun-serve
kind: fix
---
A host that answers a firing with 503 and a Retry-After is asked again after that time, and it isn't counted as a try, for up to an hour.
