---
packages: @parcha/agentrun-serve
kind: fix
---
The `agent-scout` template's per-run budget is $5.00 instead of $3.00, at the same `medium` effort, and the console's Suggested agents page says each scan is capped at $5. A budget is a cap, not a price: a scan still costs what it reads. A host that refuses a run whose cap is below its effort's floor, with medium's floor above $3.00, refused every scan, and with a deploy check on that floor it refused the template itself. The package is now version 0.2.0, and a server holding a scout made from another version writes the shipped package onto it before its next scan, as an apply with `agent_id` does: the scout keeps its id and runs, and scans under the $5.00 budget. A scout a person edited since its package was applied keeps the edit, and the server logs `scout_update_skipped`.
