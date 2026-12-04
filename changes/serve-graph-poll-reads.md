---
packages: @parcha/agentrun-serve
kind: fix
---
A poll of a workflow run's graph (`GET /runs/{id}/graph`) no longer reads every decision receipt again. A receipt is written once, so the server keeps each run's receipts as it read them, and a poll reads the receipts' count and only those written since. Before, the receipts cost a poll 2N + 2 journal reads for a run with N decisions; now they cost 2, plus 2 for each receipt that is new since the last poll. The graph it serves is unchanged.
