---
packages: @parcha/agentrun-web
kind: feature
---
- `searchText(answer)` and `webFetchText(answer)`, the text a model reads for each tool's answer, are exported from the package's entry. They stay there: neither moves to `@parcha/agentrun-web/server`.
- `jevWebDecider` is overloaded: given a `JevWeb` it returns `{ decider, model }`, never `undefined`, so `jevWebDecider({ … }).decider` needs no `!`; given `null` it returns `undefined`. Its `key` may be `string | undefined`, so `process.env.TYPESAFE_API_KEY` passes as it is; a missing or blank key still throws a `TypeError`.
