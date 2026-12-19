---
packages: @parcha/agentrun-serve
kind: fix
---
A purge of a learned workflow's writer keeps the revision's cost share (`K`) for any unpurged run whose launch seed offered it, or whose offered workflow can still serve an older committed champion while a newer revision replays, before that run has written metrics, instead of dropping it to the default `K`. Saved run ids are read in bounded groups so large ledgers stay under the store's bind-parameter limit.
