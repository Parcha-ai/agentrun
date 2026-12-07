---
packages: @parcha/agentrun-serve
kind: fix
---
Learning no longer reads a run whose final answer the model's output limit cut as a completed run. Before, such a run (ended `completed` with `result.cut`) was learned from like any completed one: its end-of-run learning could ask a compile turn on it, and it counted toward an agent's `compile_after` and could serve as a compile trace.
- Its end-of-run learning is told the run `failed`, so its end asks no compile turn, as on any failed run.
- Its end keeps `stop: "output_limit"` on the run's metrics, and compile counts no such run as a completed run: neither toward `compile_after` nor as a trace. An end whose metrics are unknown keeps no stop.
- The run's own read is unchanged: it still ends `completed` with `result.cut`.
