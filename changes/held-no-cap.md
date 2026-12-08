---
packages: @parcha/agentrun-serve
kind: breaking
---
A held computer no longer takes `max_cost_usd`. POST /v2/computers/held with it is now 422 `not_allowed` at `max_cost_usd`, and `computers_start` no longer offers it (one sent anyway is refused in the same words). The cap was taken but never ended a held computer: a run's cap stops it at its next model request, and a held computer's run has no agent, so its time went on past the cap. A held computer is bounded by its `hold_minutes`, its release, and the janitor.

Who breaks: a caller that sends `max_cost_usd` to POST /v2/computers/held or `computers_start`. Leave it out; release the computer when you are done.
