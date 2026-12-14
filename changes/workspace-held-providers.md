---
packages: @parcha/agentrun-serve
kind: feature
---
Workspace tokens can start held computers on the operator-backed cloud providers listed in `AGENTRUN_WORKSPACE_HELD_PROVIDERS`. An empty list offers no workspace computers. The optional `AGENTRUN_COMPUTER_ARCHIL_REGION` setting lets a server offer stand-alone Archil sandboxes while keeping run folders on its own disk.

A workspace start that needs a fallback after a restart checks the current provider list before creating another run. Computers already running remain readable and releasable. Once all remaining providers have been skipped, a read or retry under the same key returns the refusal even if a provider becomes available again.
