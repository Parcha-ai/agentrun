---
packages: @parcha/agentrun-serve
kind: fix
---
An address with a malformed %-escape (`#/workflows/%E0/edit`, `#/agents/%E0`) now opens that section's list instead of crashing the console: `decodeURIComponent` threw inside its router.
