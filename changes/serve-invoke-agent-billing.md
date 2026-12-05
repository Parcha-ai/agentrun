---
packages: @parcha/agentrun-serve
kind: feature
---
A run billed to a plan says `agentrun.billing=plan` on its `invoke_agent` span, as its chat spans already did: a plan harness's run from its start, and any other run once a request a plan billed ends. Sentry's Agents view, which lists runs by that span, can now tell a plan run (no tokens, no cost) from a run whose price it does not know.
