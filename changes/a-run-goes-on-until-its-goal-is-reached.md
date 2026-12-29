---
packages: @parcha/agentrun-serve
kind: feature
---
A run can go on until its goal is reached. With `AGENTRUN_RUN_GOES_ON` set (off by default, and only with
`AGENTRUN_RUN_WAKES=1`), a turn that ends with no wake set is read by a fresh model request. While something is left and the
run can go on, the server sets one wake on it; after three in a row that came no nearer to the goal, or 30 in all, it tells
the person that the run waits for them. The wake is the run's `wake`, which a person can take away; a stop or a cancel ends
it. A run with such a wake to come says `goes_on: true` on its read, in the lists and in its webhook notice. A shared run
shows that it goes on, not why.

A run's start and a message take `goal` from the server's host: `host_key`, the `model_key` is one the host made, and
`by_host`, the words are the host's own and no part of the goal. `POST /runs/{run_id}/stop?by_host=true` is a stop of the
host's own: the goal stays. `capabilities.features.run_goes_on` says that a server takes them.
