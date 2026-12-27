---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose claim on a run another runner took while its own work on it was ending now says so (`lost its claim on`) and counts it with its other lost claims. Before, only the refused release was in its log.
