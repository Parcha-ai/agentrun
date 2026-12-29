---
packages: @parcha/agentrun-serve
kind: fix
---
**`by_team` is about the stop of the run's newest turn.** A person's message that was waiting as a stop ended the turn is a turn of its own: `pending.by_team` says whether its team stopped that one, whoever stopped the turn before it.
