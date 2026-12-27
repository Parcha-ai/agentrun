---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose learning a purge already refuses no longer spends its compile turn. When another run of the agent was purged after the run started, the run's end now asks the store before the compile turn: the learning is dropped `purged_since_seed` as before, with no model request and a compile cost of 0. An owner's correction that came with a due compile turn is dropped with it. A purge that lands during the turn is still refused at the merge.
