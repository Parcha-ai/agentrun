---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: feature
---
A Codex run answers `initialize` about 90 ms sooner (measured 162-171 ms down to 71-82 ms, the copy included). A runner now makes a seed of Codex's five state databases once, beside its claims from its start, under `<data>/harnesses/codex-state-seed/<version>/`. The pinned binary makes it in an empty home with no key or auth in its environment, in about 340 ms; no claim waits on it, and a run claimed before it is there starts as before. Each Codex run starts on its own 0600 copy instead of migrating them itself. The seed holds schema only. A run reads it only if it is the data owner's, writable by no one else, free of links, and stamped by this very binary with matching hashes; otherwise the run starts as before and the runner's log says why. New exports: `makeStateSeed` (with a `signal` to stop it), `readStateSeed`, `STATE_SEED_FILES`, and the adapter option `stateSeed: { root, owner }`.
