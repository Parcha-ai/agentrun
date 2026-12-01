---
packages: @parcha/agentrun-dsl
kind: feature
---
A host can declare a tool's result schema once, as `{ name, outputSchema }` in the `tools` it passes to `validateWorkflow`, `dryRunWorkflow` (new `tools` option), `runWorkflow` and `runWorkflowSlice` (new `deps.tools`), and `authorWorkflow` (new `tools` option, so a candidate may leave `out` off a declared tool call). A `via: tool` call may then leave off `out`: validation, the dry run and the run use the declared schema, added to the workflow as schema `tool:<name>`. `withToolResults(workflow, tools)` returns the workflow as the interpreter sees it. A call that names its own `out` keeps it; a workflow schema already named `tool:<name>` is never replaced. Without declarations nothing changes, and `tools` given as names still only checks names.
