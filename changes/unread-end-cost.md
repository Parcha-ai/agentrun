---
packages: @parcha/agentrun-serve
kind: fix
---
When a follow-up fails before its loop writes an end, usage, learning and replay totals now use the whole run’s booking. If the runner cannot read it, the run counts as unpriced instead of keeping the previous turn’s cost.
