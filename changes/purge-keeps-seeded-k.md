---
packages: @parcha/agentrun-serve
kind: fix
---
A purge of a learned workflow's writer keeps the revision's cost share (`K`) for any unpurged run whose launch seed offered it before that run has written metrics, instead of dropping it to the default `K`.
