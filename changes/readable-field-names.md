---
packages: @parcha/agentrun-dsl, @parcha/agentrun-workflow-ui
kind: fix
---
The workflow editor offers only names a workflow can read. A key with a dot in it (`"invoice.ready"`, returned by a code step) is no longer offered in conditions, placeholders or the output path: a path splits at each dot, so a condition on it could never be true. A code step's label with a space in it ("Add up lines") is no longer offered as a `{placeholder}`, which the run left as text. Conditions still offer it. `namesInScope` and `outputNames` in `@parcha/agentrun-dsl/edit` leave out names with a dot.

The pickers, the note after a rename and a run's step panel name a step by its label alone ("Add up lines"), without its path in the document ("/root/steps/0/body"). The path stays where two steps have the same label.

In a run's graph, the dashed frame of a loop, a map or a child workflow no longer shows through its card, and the key draws "Escalated" in the colour of the card.
