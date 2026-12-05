---
packages: @parcha/agentrun-dsl
kind: feature
---
`@parcha/agentrun-dsl/edit` has what a property panel needs. `setBranchCriteria` writes a judged route branch's criteria, and `setSchema` writes or removes a schema of the document or of a child workflow, refusing to remove one that `schemaUsers` says a field or another schema names. `namesInScope` lists the names a node may read and what writes each, by the scope rules `rename` uses, and `readsOf` lists the references a node makes, each with its JSON Pointer. `openPlaceholderAt` finds an open `{placeholder` at a cursor, `freshName` gives a name no scope uses, and `placeholderNode` gives the smallest node of a kind, its required fields holding the `FIELD_PLACEHOLDERS` the validator flags.
