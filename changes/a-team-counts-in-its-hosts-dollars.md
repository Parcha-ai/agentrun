---
packages: @parcha/agentrun-serve
kind: feature
---
A host that keeps its budgets in dollars of its own can send a run's cap in them: `host_cap` (`{ usd, rate }`, `usd` a sum or `none`) beside the cap of a start or a raise, from a server token alone (`capabilities.budgets.host_cap`). The `team` tool then checks and says every sum in those dollars; the run is still held to `max_cost_usd`. On every server the tool now reads the lead's cap as it stands: a raise or a lowered cap counts, where it used to see only the cap the run started with. A start's answer says that the worker is not up yet, and `list` names an agent whose last start was refused, with why.
