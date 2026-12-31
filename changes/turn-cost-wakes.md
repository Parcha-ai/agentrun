---
packages: @parcha/agentrun-serve
kind: feature
---
A host can resume a run waiting at its turn limit by delivering a wake with `max_turn_cost_usd`. A wake without a limit waits. A question paused by the host still needs its answer. When a computer was unavailable, a wake kept for the next opening leaves the turn limit to the message that opens it. Check `features.messages.turn_cost` before sending the field.
