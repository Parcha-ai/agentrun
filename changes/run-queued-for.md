---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run's read and list item can say why a `queued` run has not started yet: `queued_for` (`queuedfor/1`), `{kind: "usage_limit", since, retry_at}` when a backend's usage limit holds its start until `retry_at`, when the backend starts it on its own. Null or absent for every other run; this server holds no start for a usage limit, so it never sends it. The console reads such a run as Usage limit in the runs list and the run's header, and its Report tab says when it starts. The TypeScript and Python clients' types carry the field.
