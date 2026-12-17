---
packages: @parcha/agentrun-serve
kind: feature
---
Protected inline media jobs bind a trusted quote to a single dispatch. After an interrupted submit, the runner checks the original receipt and keeps uncertain work pending. Only confirmed nonexecution with acknowledged retirement permits a replacement. The route stays off until a compatible adapter and host are available. Each eligible runner must also have the host receipt sink configured before a protected program can start.

A certified follow-up starts its own media history on the active turn. Unfinished jobs stay bound to their original turn and cannot be submitted as new work on a later turn.

Temporary receipt delivery failures keep the original media handle available and leave the receipt pending. The runner saves the completed output and retries outstanding receipts after five seconds, doubling the delay up to one minute. A retry uses the host receipt sink alone. It needs no media workspace and never resubmits the job or reads its result again. Cancellation during this wait is recorded and takes effect after delivery. Timeouts and rate limits remain retryable. A permanent rejection stops retries for that call. The runner finishes delivering other calls before reporting the receipt failure, even when cancellation is pending. Replacement still requires acknowledged nonexecution.

When a protected job cannot fit the available budget, a valid raise wakes the run. The runner records the raise before reassessing the same step. It also checks again after five seconds, doubling the delay up to one minute while the budget remains insufficient. A balance pause still waits for funding.
