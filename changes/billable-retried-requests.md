---
packages: @parcha/agentrun-serve
kind: fix
---
The run read now excludes every non-billable usage line from `cost.billable_usd` once, including an unfinished request retried after runner shutdown. The existing exception for a run whose only unknown costs are paid calls marked `cut_unpriced` still applies. Any other unknown excluded cost leaves the bill unknown. The full cost and the room for learning stay unchanged.
