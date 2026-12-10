---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A pi run stopped for good in a provider's words now ends right away. Before this fix, if a sandbox's start failed because Archil answered 503 while the run's folder was synced, the run stayed running for a minute or more. That stop refuses the run's next model request in the start's own words, and pi asks a request again when its error looks like a passing failure: a bare 503, "timed out" or "connection" words. So pi kept retrying a request that would never be sent. Every spend-cap refusal from the model proxy, including a stop for good, now ends with `CAP_FINAL` (exported from `@parcha/agentrun-kernel/kernel/cap`): ` (spend_cap_reached: the run is out of budget, so this request is not asked again)`. pi reads that as final. The refusal's code, its words before the suffix, and how the run ends are unchanged. A refusal with no cap code in its fields gets no suffix.
