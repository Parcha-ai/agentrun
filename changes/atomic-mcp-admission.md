---
packages: @parcha/agentrun-serve
kind: feature
---
On protected runs, a trusted adapter resolves each MCP operation before dispatch. A batch of up to 64 items needs one decision covering every ordered item. Larger batches are refused in full. A person's approval covers at most the displayed price for the whole call. If any item lacks a rated price, the runner refuses the call before spending that approval. A refusal or expired approval sends none. A missing receipt stays uncertain and the runner never sends the whole batch again after dispatch. A temporary failure to deliver a receipt leaves it pending and preserves the tool reply.

New launches stay disabled until compatible runners and adapters cover the tool grants. Existing protected calls keep their checks during drain. A missing bridge, unsupported operation or missing call identity prevents dispatch.
