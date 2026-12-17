---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
A fal job with no price of its own (fal states a rate, but its units can't be read from its input, or it is held at an estimate of its settings) is now booked within the hold it actually had, in provider dollars: up to $3, what a reduced room left, or its share of a batch's room. Its billed units at fal's rate book up to and including that hold. Above it, nothing is booked: the job stays unknown at its hold and `fal_unpriced_over_hold` is logged. Before, a late report of 999,999 units on a $3 hold booked $1,111.11.
This holds on the built-in fal tool (fal's queue, and the model gateway when it states no cost) and the fal MCP server (in its claim, on a later claim, after a restart and in a batch). The hold goes on the job's receipt and survives a reload; it is never a charged ceiling. A cost fal states, $0 or above the hold included, a cost the gateway states, priced jobs and jobs held at an estimated length are unchanged. A run with no cap holds nothing, so its jobs' receipts carry no hold and are booked as before, as is a receipt written before this change. A job held at $0 under a cap is bounded at $0.
- The cap's `Admission` now carries `uncapped: true` on a run with no cap, so a $0 `heldUsd` there is told apart from a step a cap held at $0.
