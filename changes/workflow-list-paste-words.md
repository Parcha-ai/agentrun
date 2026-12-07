---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve
kind: fix
---
A node with no `out` now fails validation with `out schema required (one of workflow.schemas)`, where before it said `out schema "undefined" not in workflow.schemas`. The code (`SCHEMA_UNKNOWN`) and the pointer are unchanged. In the console, the New workflow page's paste refusal lists an issue whose words already name its node (`root.steps[0] (j): ...`) without its pointer before them, and the Workflows and Agents lists count a workflow's nodes as its editor does (Blank reads "1 node", not "2 nodes": a chain that only holds steps is not counted).
