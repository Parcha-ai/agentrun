---
packages: @parcha/agentrun-serve
kind: fix
---
A Mode 2 run in a process of its own reaches its process sooner. Its runner used to read the server's Archil settings and key and the run's disk at Archil only at the run's inputs, after the claim's keys, slot, viewer, tracing and scratch, though it needs none of them. It now begins that claim as soon as the claim's environment is read and makes it beside them; the inputs wait for it, and the run's disk is still read at Archil once a claim. No mount credential is minted there. With a 5 ms store and a 100 ms Archil round trip, a claim's spawn came 25 ms sooner (median of 6).
