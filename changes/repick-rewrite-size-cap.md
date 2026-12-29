---
packages: @parcha/agentrun-serve
kind: fix
---
With `learning.repick` on, a compiled workflow near the workflow.json size cap is now committed with its re-pick rewrite. The rewrite copies the answer step for its second pass, which pushed most real drafts past the cap, so every rewrite was refused and the draft was kept as compiled with only a server log line to say so. The cap now bounds what the compile model wrote: a workflow.json carrying the host's exact re-pick marker is measured without the marker and its clone, and is refused unread past three times the cap in all. A draft the model wrote past the cap is refused as before. The run's learning read says what became of the re-pick on the compile's record (repickstatus/1): `compiled.repick.outcome` is `rewritten`, `unreached` (the rewrite does not reach the loop) or `refused` with the `rules` the checks refused it by.
