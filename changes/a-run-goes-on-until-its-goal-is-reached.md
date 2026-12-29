---
packages: @parcha/agentrun-serve
kind: feature
---
With `AGENTRUN_RUN_GOES_ON` set (off by default), a turn that ends with no wake set is read by a fresh model request. While
the goal is still open and the run can go on, the server wakes it; after three wakes that brought nothing new, or a day
without a wake of its own, it tells the person that the run waits for them.
