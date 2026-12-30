---
packages: @parcha/agentrun-serve
kind: fix
---
The result of `ask_person` puts a full stop after the question only where it ends in no mark of its own (`?`, `!`, `.`, `…`, `？`, `！`, `。`): "Asked the person: Green or blue? Waiting for their answer." The console's demo reads the same.
