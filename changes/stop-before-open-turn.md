---
packages: @parcha/agentrun-serve
kind: fix
---
A run that was stopped or cancelled while no runner held it now ends before anything its last turn left open goes on: the next runner reads the run's stop before it opens that turn again. When the store does not answer, the runner tries three times and then hands the run back for a later claim, so the turn never goes on without that answer.
