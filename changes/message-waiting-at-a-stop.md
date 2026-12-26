---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude
kind: fix
---

A message sent to a working run counts as taken once it is part of the conversation the model reads next, not when it is queued. One still waiting when the run is stopped or cancelled is listed in the run's `refused_messages`, or runs as the next turn when it was sent without a mode, and is no longer lost. The same holds when another runner finishes the run. A message the run had taken is listed there too when the run is cancelled before anything of its answer came, also the message that started the turn. This change covers a run that is stopped or fails while it is working. A message that waits while a run is paused is not covered yet.
