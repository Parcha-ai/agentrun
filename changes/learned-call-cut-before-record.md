---
packages: @parcha/agentrun-serve
kind: fix
---
A learned workflow call that the agent's gate let go, and that a crash then cut before the call kept any record, is now counted in the run's `workflow_calls`. It reads `failed` with an unknown `usd`. Before, it was left out. If every other learned call in the run was refused, the run then read as the agent's own, even though the cut attempt may have run nodes and spent. The gate's allow mark now names the workflow and its digest. Marks written before this change hold only the call's id, so they still name nothing.
