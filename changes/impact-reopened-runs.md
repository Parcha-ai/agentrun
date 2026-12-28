---
packages: @parcha/agentrun-serve
kind: fix
---
An agent's learning `impact` no longer counts a run that a message opened again after it answered: it is left out of both sides, their `runs` included, as the time between is waiting. A run opened again only by a grade or a correction still counts, at the time to its first answer. A run that keeps no learning rounds is not told apart: opened again, it still counts its waiting time.
