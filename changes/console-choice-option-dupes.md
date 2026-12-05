---
packages: @parcha/agentrun-serve
kind: fix
---
The workflow editor's question editor refuses a choice option named the same as another option of that question, whether renamed or added, and says so. Before, the schema got the name twice in its enum and kept only one of the two options' criteria. A refused new option keeps its box open, with what was typed, so it can be named again. A choice that already holds a name twice, as written in the workflow's JSON, can still be edited here and repaired by renaming or removing a copy.
