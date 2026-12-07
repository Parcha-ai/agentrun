---
packages: @parcha/agentrun-serve
kind: fix
---
An agent granted more monid endpoints than monid's rate lets one save read is pinned over its next saves, instead of being refused at every save. One server's saves send at most 55 of a monid key's reads (the listing, an inspect) in any minute, each at once while there is room, so a save no longer meets monid's 429. monid's hold on the key holds every save's reads on it: a 429's whole Retry-After, and RateLimit-Remaining 0 until RateLimit-Reset. An endpoint's inspect is kept for a day, so a save that ran out of time leaves what it read to the next save of the agent.

A save's 422 now says why each monid grant it could not pin was refused, in its field's `reason`. `unread`: monid's read of the grant got no usable answer then (monid out of reach, no answer in the save's time or inside monid's hold on the key, 408, 429 or a 5xx), so the same save sent again may pin it; its words still say its listing "could not be read". `refused`: monid refused it (the key, 401; the wallet, 402; the endpoint, 403 or another 4xx; an endpoint or provider it does not list), now in words of its own ("monid refused to read it", "monid refused to list its endpoints"), never "could not be read". A grant refused by a rule of the server's (no key, a wildcard past 50 endpoints, two endpoints under one name) stays `not_an_option`.
