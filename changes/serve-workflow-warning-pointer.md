---
packages: @parcha/agentrun-serve
kind: fix
---
A call node whose tool the revision's `tools` leave out is now warned of on its node, and by a save as well as by `POST /workflows/validate`. Validate used to write the `TOOL_NOT_LISTED` warning with no pointer the console could read, so the workflow editor drew it on the whole workflow, at line 1. It now reads `TOOL_NOT_LISTED at <pointer>: <message>`, the format the DSL's other node warnings use, with the pointer at the node's `tool`, and the editor draws it on that node. A save (`POST /agents`, `PUT /agents/{agent_id}/definition`) used to drop the workflow's own warnings and answer `warnings: []`. It now returns the warnings validate gives for the same tools, each as a warning at its pointer under `definition.workflow`, with its `code` and the reason `invalid`. A definition that names no `tools` gets no `TOOL_NOT_LISTED`, as validate gives none without `tools`. The save still takes the workflow, and the run still binds the tool.
