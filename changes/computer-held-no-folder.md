---
packages: @parcha/agentrun-serve
kind: feature
---
A computer started with `POST /v2/computers/held` (and the MCP `computers_start` tool) has no agent, so it holds no run folder on any provider, Docker included: nothing of a run's is mounted in it or written beside it, no Archil disk is claimed, and its run's files are none. So a Modal, Daytona or E2B sandbox, a desktop or a phone whose keys and daemon are ready now comes up on a local Mode 1 server, and a Mode 2 server starts one without Archil. Its run reads `computer.held.agent: false`, and `POST /runs/{id}/start` or a message on it answers 409 `agent_not_runnable`. `GET /v2/computers/providers` and `computers_providers` rank providers by that readiness. An agent's run, `POST /runs` with `hold: true` included, keeps the folder rule, and Settings' `GET /v2/computers` `ready` still describes it.
