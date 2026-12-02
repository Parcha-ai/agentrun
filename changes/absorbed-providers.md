---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
A server can pay its own decision and web providers apart from a run's budget. `AGENTRUN_ABSORBED_PROVIDERS` (comma separated, empty by default) names them: a hosted server sets `jev,typesafe,parallel,exa,firecrawl`. A step a named provider charges is never refused for the run's cap or allowances, and what it costs counts against neither; each charge is still booked under its provider, so `GET /runs/{id}/usage` shows it. A run whose only allowances are model and computer offers then reaches its first decision instead of stopping with "jev has no allowance". A keyed web request with no price here is sent and booked at $0 when its provider is named, and refused unsent as before otherwise. With the variable unset, nothing changes: a run's cap holds every provider.
