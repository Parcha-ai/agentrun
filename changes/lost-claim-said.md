---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose claim on a run ran out while its own work on it was ending now says so (`lost its claim on`) and counts it with its other lost claims, whether or not another runner has taken the run yet. Before, only the refused release was in its log.
