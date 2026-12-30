---
packages: @parcha/agentrun
kind: fix
---
`agentrun pi` now says `agentrun: the run has ended. Its conversation is kept; send a message to go on with it.` when a run has ended, so the notice holds whether the terminal was away, parked on a paused run, or attached. A message the run refuses on a live connection is also restored to the editor above anything typed meanwhile, so it can be sent again with one Enter.
