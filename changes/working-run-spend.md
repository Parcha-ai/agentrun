---
packages: @parcha/agentrun-serve
kind: feature
---

`GET /v2/runs?status=working&view=light&spend=true` adds to each working run what it has booked so far on paid tools and
computer time (`runslight/2`), read for the whole page at once. Only a run that can have an end-of-run learning turn has
its root conversation read, once. Browser time and model tokens are not included. `incomplete: true` marks a list with
something left out. Computer time gives both all of it and the part not booked yet: while a run works, the booked part
lags by up to 300 seconds per computer. Summed over all turns it is never over what it ends at; one turn's figure can be
over or under, since time not booked yet is spread over all the turns by their length. As `GET /runs/{id}/usage`, the
paid calls leave out the end-of-run learning turn and computer time includes it. Without `spend` the answer is
unchanged.
