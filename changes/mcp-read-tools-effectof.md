---
packages: @parcha/agentrun-serve
kind: feature
---
In a learned workflow, a call node on an MCP tool whose listing in the run's pin says `readOnlyHint` (and not `destructiveHint`) is now a read to the workflow engine. When a sibling's failure or a stop cuts it mid-flight, it is abandoned, and the run's failure no longer counts it as an uncertain sibling effect to reconcile. A tool listed with no `readOnlyHint`, or with `destructiveHint`, is still a write. Only the pinned listing counts: the one the run's revision was saved with, from the server the operator connected. A server that starts saying `readOnlyHint` later, or anything the workflow document says, changes nothing. Workflow revisions are unchanged: their call nodes run built-in tools only.
