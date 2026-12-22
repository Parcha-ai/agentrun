---
packages: @parcha/agentrun-dsl, @parcha/agentrun-workflow-ui
kind: fix
---
The workflow editor knows the fields a code step returns. A loop that stops on a field its own code step sets no longer shows "Nothing before this node is known to set", and the field is offered in conditions, placeholders and the workflow's output path. `namesInScope` and `outputNames` in `@parcha/agentrun-dsl/edit` list the record keys the code names in place of the step's label, and the label only while the code could return something else. `./edit` now reaches `acorn`, a parser with no dependencies.

A call's poll can stop on a value inside a list (`items.0.ready`) or a shared schema. The editor offered these paths and a run reads them, but `validateWorkflow` refused them with "the poll could never settle". It now refuses only a path the result's schema rules out.
