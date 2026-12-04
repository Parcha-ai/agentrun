---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow run parked at its cost cap (`input_required`) no longer draws the node and map item it stopped in as working, with the pulse: the run graph draws them held, as it already did for a paused run. A held item among more than 30 now has a look of its own instead of the plain one a pending item has.
