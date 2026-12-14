---
packages: @parcha/agentrun-serve
kind: fix
---
A failed run's error now carries its class (`details.reason`) in cases where it used to carry none.
- An end the runner writes always keeps a class: the one it was given, else `internal`, the class its `run_ended` line already says.
- When the store refuses the end's journal commit, only the row's words survive. A run ended in the runner's own words still serves its class from them. That covers a turn that lost its runner too many times (`platform`), a store fault (`platform`), a process death (`child_exit`) or a session that closed itself (`internal`) past the turn's budget.
- A run whose computer start its provider refused, as an earlier server stored it (the same sentence without the `computer_unavailable: ` code before it), now serves `computer_unavailable` with `details.reason` `start_refused`, as a run ended that way now does.

One case still serves no class: a run whose journal refused its end, and whose class lived only in the error its loop threw.
