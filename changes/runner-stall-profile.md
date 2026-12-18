---
packages: @parcha/agentrun-serve
kind: feature
---
A runner whose event loop is held names the code that held it, as a server does: a `runner_stall_profile` line with the runner's name and the three busiest functions of a 10 s CPU profile, taken from a worker thread once the loop is held for 500 ms, at most once in 10 minutes. A held runner loop delays every run it holds and their claim renewals. `AGENTRUN_STALL_PROFILE=0` turns it off, as on the server.
