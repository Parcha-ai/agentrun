---
packages: @parcha/agentrun-serve
kind: feature
---
On protected runs, a trusted adapter resolves each MCP operation before dispatch. A batch needs one decision covering every ordered item. A refusal or expired approval sends none. A missing receipt stays uncertain and the runner never sends the whole batch again after dispatch.

New launches stay disabled until compatible runners and adapters cover the tool grants. Existing protected calls keep their checks during drain. A missing bridge, unsupported operation or missing call identity prevents dispatch.
