---
packages: @parcha/agentrun-dsl
kind: feature
---
`@parcha/agentrun-dsl/edit` edits a workflow document as JSON, one pure function per edit: `insert`, `remove`, `move`, `duplicate`, `wrap` (in a map, loop, route, parallel or chain), `unwrap`, `addBranch`, `removeBranch`, `renameBranch`, `setField` and `rename`. Each takes the document and returns `{ doc, moved, added, removed, changed }`. The input is never mutated, every subtree the edit did not touch keeps its bytes, and `moved` maps each node whose graph path changed. An edit that would break the document's structure throws an `EditError` with a code from `EDIT_ERROR_CODES` and the path it is about, and writes nothing. `rename` carries the key an agent, decide or extract node writes under its label to every placeholder and state path that reads it in scope. The module imports only the graph and the node vocabulary, so a browser bundles it.
