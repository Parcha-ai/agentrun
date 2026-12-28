---
packages: @parcha/agentrun-serve
kind: fix
---
A message held while a run's computer starts, whose hand-over to the run's loop fails, is no longer passed by a later message: the later ones wait until it has gone through. If it cannot be handed over after a few tries, the run's next message tries it again first, and else the run's next claim does.
