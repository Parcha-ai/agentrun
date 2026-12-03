---
packages: @parcha/agentrun-serve
kind: fix
---
An agent granted more monid endpoints than monid's rate lets one save read is pinned over its next saves, instead of being refused at every save. One server's saves send at most 55 of a monid key's reads (the listing, an inspect) in any minute, each at once while there is room, so a save no longer meets monid's 429. monid's hold on the key holds every save's reads on it: a 429's whole Retry-After, and RateLimit-Remaining 0 until RateLimit-Reset. An endpoint's inspect is kept for a day, so a save that ran out of time leaves what it read to the next save of the agent.

A save's 422 now tells a monid grant it could not read apart from one monid refused: its field's `reason` is `unread` when monid's listing of the grant got no usable answer then (monid out of reach, no answer in the save's time or inside monid's hold on the key, 408, 429 or a 5xx), so the same save sent again may pin it. Any other refusal (401, 402, 403, another 4xx, an endpoint monid does not list) stays `not_an_option`. The words are as before.
