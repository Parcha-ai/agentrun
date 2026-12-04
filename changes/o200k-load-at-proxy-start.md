---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: feature
---
A model proxy starts reading the o200k_base vocabulary when it starts, for a Codex policy whose model o200k_base counts, so the session's first request no longer waits half a second to a second for the read in a fresh process. A `ProviderPolicy` names that work with the new `prepare()`, which the proxy calls at its start and never awaits; the kernel's `o200kLoad()` is the vocabulary's. The vocabulary is parsed in slices with the event loop let run between them, and in half the time it took, so the early read never holds up the session's own start. A read that fails is met by the first count as before: the request keeps its byte bound and the failure is logged on it.
