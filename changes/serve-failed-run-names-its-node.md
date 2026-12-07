---
packages: @parcha/agentrun-serve
kind: fix
---
A failed workflow run's error names only the node that failed. A map whose `check` decision got a 401 after `pages` finished used to end with `failed at pages, check: ...`, and so did one whose other items' `pages` were cut by that failure. Now it ends with `failed at check: ...`. The run's graph (`GET /runs/{run_id}/graph`) changes to match: a node the failure only interrupted reads `stopped`, not `failed`, as it already did in a cancelled or escalated run. A failure reads `failed` where the run's journal records it (a decision that failed, a model node out of attempts) and in the nodes that hold it; a decision that failed in an item whose failure a map collected is never taken for the run's failure. A call's failure leaves no record, so the one node left unfinished is named, as before (each map item's unfinished work counted apart); when several were left unfinished, none of them is named, and a map they ran in still is.
