---
packages: @parcha/agentrun-kernel
kind: fix
---
When a run's process is replaced in the middle of a turn, the new process's first request is bounded by the last bill,
also where only the system prompt (a Responses request's instructions) changed: that bill, the whole new prompt's bytes,
what the request adds and its shared thinking, none of it priced as cached. A host that implements
`ProviderPolicy.inputAfterMark` may now answer such a bound as `{ atMost, promptChanged: true }`.
