---
packages: @parcha/agentrun-serve
kind: fix
---
A pane run held to a turn budget no longer counts a provider the server absorbs (`AGENTRUN_ABSORBED_PROVIDERS`) against its cap. Two places counted it. The pane's cap was built without the absorbed providers, unlike a headless run's, so their spend took room from the first request. And once live usage sampled the run, the runner's room counted their sampled lines again. On a $5 pane run whose $3 model answer the server absorbs, a $3 paid tool was refused for room; it is now admitted, before and after a sample. A provider the server does not absorb still counts, as before. Only the runner's room changes: live usage lines, `GET /runs/{id}/usage` and the turn budget reported to the host still include the absorbed spend, so the reported spend can read higher than the room the runner works from.
