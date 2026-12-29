---
packages: @parcha/agentrun-serve
kind: fix
---
When a host permanently rejects a tool receipt, the runner keeps the original evidence and stops retrying that call across restarts. Other calls can still deliver their receipts. A media run collects an already accepted job once, records its cost and credits locally, and reports the rejection without submitting the job again.
If the submit reply was lost, the runner asks the gateway about the original request. An inconclusive answer keeps the booking open. Only an explicit confirmation that no job was created releases the hold.

Temporary delivery failures remain eligible for retry. A metered receipt must include the provider amount, even when it is zero.
