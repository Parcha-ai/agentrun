---
packages: @parcha/agentrun-serve
kind: feature
---
The server's own decision and web providers no longer draw on a run's budget. Jev (billed by `typesafe`) and the web tools' `parallel`, `exa` and `firecrawl` are the server's to pay: a step they charge is never refused for the run's cap or allowances, and what it costs counts against neither. Each charge is still booked under its provider, so `GET /runs/{id}/usage` shows it. A run whose only allowances are model and computer offers now reaches its first decision instead of stopping with "jev has no allowance". `AGENTRUN_ABSORBED_PROVIDERS` (comma separated) replaces the list; set it empty to hold these providers to the cap as before. A keyed web request with no price here is now sent and booked at $0 under its provider instead of refused.
