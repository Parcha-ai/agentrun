---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow's model node takes only the tools the runner binds for it, web_fetch and web_search: the save check, capabilities and the run's claim now read that one set. Three contract changes:
- `GET /capabilities`: `tools[].nodes` is now false for read, write and edit, and `workflows.node_tools` lists only web_fetch and web_search (it listed read, write and edit too).
- Saving, `POST /workflows/validate` and a package apply (which saves through the same check) refuse a workflow model node naming a tool outside that set: a 422 on `definition.workflow` (`not_an_option`, one issue per tool), and in validate a `NOT_RUNNABLE_HERE` issue in the same words. A save used to accept a node naming read, write or edit, and now refuses it. For read, write, edit, the bash tools and browser, the message is the reason the run's claim already gave ("A workflow's model node names read, which the runner does not bind for a model node yet (it needs the run's workspace or computer)"), followed by the tools a model node takes here. Any other name keeps "A workflow's model nodes get the tools web_fetch, web_search here; this workflow also names …".
- Starting a stored revision whose model node names such a tool is now `409 agent_not_runnable` (`details.unbound`), in the same words, instead of a run created and then failed at its claim. Nothing that ran stops running: the claim already refused every such revision, so no run of one ever got past it.
