---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow's model node is offered, and saved with, only the tools the runner binds for it: web_fetch and web_search, read from one set. `GET /capabilities` `workflows.node_tools` lists those two (it listed read, write and edit too), and its `tools[].nodes` is false for read, write and edit.
- A save now refuses what it used to accept: a workflow whose model node names read, write or edit is a 422 on `definition.workflow` (`not_an_option`). Its message starts with the reason its run's claim already gave ("A workflow's model node names read, which the runner does not bind for a model node yet (it needs the run's workspace or computer)") and names the tools a model node takes here. `POST /workflows/validate` lists it as a `NOT_RUNNABLE_HERE` issue in the same words. A model node naming browser, refused at save already, is refused in that reason too.
- Nothing that ran stops running: the claim already refused a revision whose model node names read, write, edit or browser, so no run of one ever got past it. A revision stored before this change is now refused when its run starts (409 `agent_not_runnable`, `details.unbound`) in the same words, where its run used to be created and then fail at the claim.
