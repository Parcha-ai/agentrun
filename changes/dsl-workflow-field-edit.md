---
packages: @parcha/agentrun-dsl
kind: feature
---
`@parcha/agentrun-dsl/edit` gains `setWorkflowField(doc, field, value)`, which writes the document's own `input` or `output` (`{ schemaId }`, and the output's optional `path`) in its place, or removes the input with `undefined`. It refuses any other field, a value with no `schemaId`, an output `path` that is not a string, and the output's removal, and every other path of the document keeps its bytes. `outputNames(doc)` lists the names the output's `path` may read, as `namesInScope` lists a node's: the input's fields and the keys written outside any map body or child workflow, each with what sets it, a terminal's fixed key included (`report_markdown` from a report or a prose artifact, `artifact` from a file artifact). Like `namesInScope`, it cannot list a key only a code node's returned record writes.
