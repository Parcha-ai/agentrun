---
packages: @parcha/agentrun-serve
kind: fix
---
A message held while a run's computer starts, whose hand-over to the run's loop fails, is no longer passed by a later message: the later ones wait until it has gone through. If it cannot be handed over on this claim, they are left for the run's next claim with it.
