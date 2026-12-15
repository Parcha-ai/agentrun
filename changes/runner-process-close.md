---
packages: @parcha/agentrun-serve
kind: fix
---
The runner now tracks when it stops accepting runs, drains work and ends command delivery in one place, with no change in behaviour.
