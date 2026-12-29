---
packages: @parcha/agentrun-serve
kind: feature
---
A run in `GET /runs` and `GET /agents/{agent_id}/runs` names its agent (`agent_name`), an archived one too. A client that shows runs of several agents needs no second read for their names.
