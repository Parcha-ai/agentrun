---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
`ComputerClient.call` takes `sync: "background"`. A client that makes the run's folder durable after each call that may change it (an Archil computer's) answers such a call once the daemon does. The sync it would have waited for is still started, shared and coalesced as before, and a `process.read` that brought output starts one too. Any other client ignores the option. The Codex TUI's bridge to the box's exec-server now passes it on its start, writes and reads. A write only hands exec-server its input, so making each write wait for a sync held every next frame back by one sync. Exec-server's own changes are synced once its answer comes back.
- Failure behavior: a background sync that fails is not reported to the caller. The next call that waits for a sync gets a sync started after it, and answers with that sync's result.
