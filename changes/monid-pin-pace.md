---
packages: @parcha/agentrun-serve
kind: fix
---
An agent granted more monid endpoints than monid's rate lets one save read is pinned over its next saves, instead of being refused at every save. One server's saves send at most 55 of a monid key's reads (the listing, an inspect) in any minute, each at once while there is room, so a save no longer meets monid's 429. monid's hold on the key holds every save's reads on it: a 429's whole Retry-After, and RateLimit-Remaining 0 until RateLimit-Reset. An endpoint's inspect is kept for a day, so a save that ran out of time leaves what it read to the next save of the agent.
