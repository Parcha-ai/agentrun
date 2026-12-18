---
packages: @parcha/agentrun-serve
kind: fix
---
The run read now excludes every non-billable usage line from `cost.billable_usd` once, including an unfinished request retried after runner shutdown. The existing exception for a run whose only unknown costs are paid calls marked `cut_unpriced` still applies. Any other unknown excluded cost leaves the bill unknown. A takeover without a priced retry keeps the full bound in `billable_usd` and leaves the learning bill unknown. When only excluded lines with priced retries carry a verified bound, the run and learning bills use the exact billable charges. Gross `usd` stays unknown, and learning room reserves the full bound shown in the usage total.
