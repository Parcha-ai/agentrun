---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: fix
---
`agentrun claude` says the question of a run that keeps its session while it asks (a browser is open), with its choices and how to answer, as it does for a parked run.
- The turn cut at the question no longer ends in an error.
- Words typed before the question was shown never answer it: they come back with the reason.
- A message sent to go on with an ended run names its mode, so a run that asks by then refuses it and the terminal says the question.
