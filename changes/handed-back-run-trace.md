---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose own process died and was handed back to resume, for example on a runner rollout's SIGTERM or a death under its turn's budget, no longer ends that claim's GenAI trace in error. Before, the runner ended every such claim's `invoke_agent` span with `error.type` `run-error`, so a rollout with runs in flight looked like failing runs to an alert on that span. The span now ends the way the in-process loops end it: no error for a claim that was handed back or ended without failing, the failure's code for a failed end, and `run-error` only where the run ended failed because its process did (gone with no end of its own, or dead past its turn's budget). Where the runner may still hand such a run back for its own close (a process gone, or dead past its budget by a machine's SIGTERM, while the runner closes), the span's end waits for that decision, so a rollout that hands those runs back reads no failure either.
