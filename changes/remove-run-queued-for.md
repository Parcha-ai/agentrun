---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: breaking
---
`queued_for` and its `queuedfor/1` tag are removed from `Run` and `RunSummary`. No server ever sent the field, so there was never a value to read: this server holds no start for a usage limit, and no backend set it. The TypeScript and Python clients' types no longer carry it, and the console's Usage limit badge and Report-tab wording for it are removed. What to do: nothing, unless your code names `queued_for`; drop that reference.
