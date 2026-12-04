---
packages: @parcha/agentrun-serve
kind: fix
---
A judge or sift node added from the workflow canvas's palette now starts with one yes-or-no question, the schema the node form's "Add a question" makes, in the same edit, so one undo takes both away. Before, the node's out named no schema, and the server refused the save until a question was added. A pick is unchanged: its one question is its instructions.
