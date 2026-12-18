---
packages: @parcha/agentrun-serve
kind: fix
---
During a runner's close, a claim's release now waits for its ledger's writes until the end of the close's window, the deadline a cut release's booking already works to, instead of a fixed release margin from when the flush starts. Before, a booking that took most of the margin left the flush running past the window's end, after its claim was no longer renewed, where its write could be refused under the run's next claim or cut off by the process's exit. Now a write that cannot land by the window's end is logged as `runner_ledger_unflushed` before the claim is given back, and the next claim counts its step at its hold, as before. A slower write that lands inside the window is now waited for, and a release with nothing to write still waits for nothing. Outside a close the flush keeps the release's margin. The close's window, the stop grace and the release's cut are unchanged.
