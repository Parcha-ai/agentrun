---
packages: @parcha/agentrun-serve
kind: fix
---
A run held to a turn budget no longer counts a provider the server absorbs (`AGENTRUN_ABSORBED_PROVIDERS`) against its cap once live usage samples it. The runner's room counted the sampled lines of absorbed providers. That was true on every turn-budget run, pane or headless, so after a sample, absorbed spend (such as jev's) took room it should not have. A pane run also counted them before any sample, because its cap was built without the absorbed providers, unlike a headless run's. On a $5 pane run whose $3 model answer the server absorbs, a $3 paid tool was refused for room; it is now admitted, before and after a sample. A provider the server does not absorb still counts, as before.

Absorbing applies only to chargers the server assigns. A priced step of one of the run's own MCP servers is booked under that server's saved name and is never absorbed, whatever the server is called. So an MCP server saved under an absorbed provider's name (for example `jev`) still counts against its owner's cap, before and after a sample. Names match exactly, as `AGENTRUN_ABSORBED_PROVIDERS` writes them.

Only the runner's room changes. Live usage lines, `GET /runs/{id}/usage` and the turn budget reported to the host still include the absorbed spend, so the reported spend can read higher than the room the runner works from. A known limit, unchanged here: on a plain cap, what a run is billed can pass the cap by its absorbed jev spend made on the run's own model key. That spend is bounded by that key's own budget, or by `AGENTRUN_JEV_OPERATOR_RUN_USD` per run on the operator key.
