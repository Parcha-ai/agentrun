---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose last answer the model's output limit cut before the model wrote any text (all of its output went to its reasoning) no longer ends `completed` with nothing to serve. It fails with `run_failed`, in the words "the model stopped at its output limit before finishing its answer", with `details.reason` `output_limit` and failure class `limit`: the model's own limit, not the platform's. This applies on every harness (pi, and a CLI's turn whose end keeps the cut). It is not asked to go on, as no cut answer is. An answer cut after it wrote text still ends the run completed on that text, with `result.cut`.
