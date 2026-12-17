---
packages: @parcha/agentrun-serve
kind: feature
---
On protected runs, a trusted adapter resolves each MCP operation before dispatch. A batch of up to 64 items needs one decision covering every ordered item. Larger batches are refused in full. A person's approval covers at most the displayed price for the whole call. If any item lacks a rated price, the runner refuses the call before spending that approval. A refusal or expired approval sends none. A missing receipt stays uncertain and the runner never sends the whole batch again after dispatch. A temporary failure to deliver a receipt leaves it pending and preserves the tool reply.

The runner rechecks the server credential after assessment and approval, before it claims the send. It retries pending MCP receipts when releasing a claim. A server configured with the trusted MCP receipt sink also retries after a restart, including receipts from earlier turns. Rejected outcomes stay pending until a follow-up change marks them terminal.

When an MCP call has no advance price or costs more than its hold, the runner applies the rate recorded at admission to its measured cost. An unpriced call keeps usage open. A media program can resume an accepted job even if its agent also grants tools the program cannot use.

New launches stay disabled until compatible runners and adapters cover the tool grants. Existing protected calls keep their checks during drain. A missing bridge, unsupported operation or missing call identity prevents dispatch.
