---
packages: @parcha/agentrun-serve
kind: feature
---
A run on a model login its host supplies (`model_access`) keeps `web_search`, `web_fetch` and `browser` on every server. Before, a server that ranks web results with a model on its own key refused such a run (`model_access_web_model`) unless its agent or the server had turned ranking off.
- The server turns ranking and picking off for these runs when it starts them, whatever the agent's tool settings say. No agent has to set `jev: "off"`.
- The page check and the MCP result check still run on the server's key, held to `AGENTRUN_JEV_OPERATOR_RUN_USD` as before, and are billed to no run. The run is never handed that key.
- `GET /runs/{id}` says so: `web_ranking` is `{ "enabled": false, "reason": "host_login", "message": "..." }`. It is absent on every other run, whose ranking is unchanged.
- The refusal code `model_access_web_model` is gone.
- Update runners too: one from before the page check was separated from ranking makes no page check for these runs (it withholds the page under `AGENTRUN_PAGE_GUARD=gate` and delivers it unchecked under `shadow` and `warn`).
