---
packages: @parcha/agentrun-serve
kind: fix
---
A run with a dollar cap no longer gets the browser by default when its provider's session time has no price on this server (an operator's `AGENTRUN_BROWSER_USD_PER_HOUR_<PROVIDER>` that cannot be read, or a provider with no list price). The cap refuses such a browser call for good, so before, the run's first browser call ended it. Now the run starts without the browser and its record says why (`GET /runs/{run_id}/browser` `reason`). An agent that names `browser` itself keeps the explicit grant.
