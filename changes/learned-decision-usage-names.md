---
packages: @parcha/agentrun-serve
kind: fix
---
A decision that a learned workflow asks inside an agentic run is now named on the run's served usage (`GET /runs/{run_id}/usage`). Its `tokens` line gives the model and provider that answered it, where it used to give null for both. The run keeps the decision's row under a document kind of its own (`agentrun.learned_decisions`), and only the served usage read reads it. Nothing billed moves: every line's figures and the total read the same as before, an operator's billing rule for Jev decisions still applies only to a workflow's own receipts, and the live usage cut still leaves the line unnamed. The run's timeline, trace, graph and cap meters never read these rows, so they show no decision row for it.
