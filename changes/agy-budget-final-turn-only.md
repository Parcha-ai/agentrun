---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-kernel
kind: fix
---
A gateway's refusal for a spent key budget (`budget_exceeded`) now ends an agy run only when it answers the turn's own request. A side call agy sends beside a turn, such as its title, can be refused when the turn's reservation takes most of the run key. That refusal now goes back to agy as the gateway sent it, and agy finishes the turn without a title, as it did before. A key that is really spent still ends the run, on the turn's next request.
- `ProviderPolicy.finalError` now gets a third argument, `{ answering }`, which says whether the request is the turn's own. Policies that ignore it behave as before.
