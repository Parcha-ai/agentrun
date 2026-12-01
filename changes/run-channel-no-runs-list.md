---
packages: @parcha/agentrun-serve
kind: fix
---
A run's own process can no longer list its agent's runs over its channel to the runner: the runner refuses `runs.list` from it, unread, and says so on its log. Before, any code in a run's process could read every run of the same agent, each one's labels, summary, metrics and cost included, so runs that different callers started on one agent could read each other's. No code in a run's process lists runs: learning's end-of-run step and the learned-workflow choice that read an agent's past runs run in the runner with its own store. The allowlist's `runs.ofAgent` entry, which named no store method, is gone too.
