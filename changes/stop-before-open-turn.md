---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude
kind: fix
---
A run that was stopped or cancelled while no runner held it now ends before anything its last turn left open goes on: the next runner reads the run's stop before it opens that turn again. When the store does not answer, the runner tries three times and then hands the run back for a later claim, so the turn never goes on without that answer. In a Codex or Claude Code run, a message written after such a stop no longer starts the calls the stopped turn left: each is answered once, as not run, or as stopped when it had begun and may have run. A stopped turn that cannot be cut ends the run after three claims instead of being handed back without an end.
