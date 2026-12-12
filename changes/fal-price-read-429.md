---
packages: @parcha/agentrun-serve
kind: fix
---

The `fal` tool no longer re-reads a price fal is rate-limiting. A 429 from fal's pricing API, through the model gateway or direct, is kept for that model for its `Retry-After` (30 s when it names none, at least 5 s and at most 120 s). While it is kept, no read of that model's price is sent, and a job is answered at once as `429: fal is rate-limiting price reads, retry after Ns`. On the model gateway, that job is sent unpriced and booked at the gateway's charge. A `Retry-After` of 2 s or less is waited out and the read asked exactly once more. A 429 whose body is cut is still kept, and a job that stops while it waits on another job's read stops waiting. Other errors are still asked once more at once, and a 429 is not asked a second time on top of that. Jobs of one model asked at the same moment now share a single price read.
