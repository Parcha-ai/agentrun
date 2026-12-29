---
packages: @parcha/agentrun-serve
kind: fix
---
The `edit` tool takes a replacement by the names other edit tools give it (`old_string` and `new_string`, `old_text` and `new_text`), in `edits` or beside the `path`, on every harness. A lone `oldText` and `newText` beside the `path`, and `edits` sent as a JSON string, are taken on every harness too. Before, such a call failed with "edits must contain at least one replacement" or on the tool's schema, and the model had to write the whole file again.
