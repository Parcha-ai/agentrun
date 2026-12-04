---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /workflows/validate` no longer calls a workflow broken when a save would take it. A call node whose tool the revision's `tools` do not list used to be a `TOOL_NOT_LISTED` issue, with `ok: false`, although `POST /agents` saved the same workflow (201) and its run binds that tool anyway. Validate now lists that call node in `warnings`, as a string that starts with `TOOL_NOT_LISTED` and names the node, its path and the tool, and answers `ok: true` when nothing else is wrong. Save and run behave as before.
