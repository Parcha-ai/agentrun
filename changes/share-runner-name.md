---
packages: @parcha/agentrun-serve
kind: fix
---
A run's share bundle (`GET /v2/runs/{id}/export`, and so `agentrun share --to`) no longer names the runner that ran it. The Timeline's claim row said "Run by runner <name> (agentrun <version>)", and a takeover row "Resumed after its runner (<name>) was lost", where a runner's name is its machine's hostname, its process id and a nonce: a laptop's hostname often names its owner, and no scrub rule reads it as personal, so a published share carried it. In the bundle those rows now read "Run by a runner (agentrun <version>)" and "Resumed after its runner was lost". The owner's own Timeline keeps the name.
