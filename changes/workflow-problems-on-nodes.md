---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow with one label on two nodes is now refused at the second node's pointer (`DUPLICATE_LABEL` at, say, `/root/steps/1`, and `definition.workflow/root/steps/1` on a save), where before it came at the document's root, so the console's editor draws it on that node. The editor also draws an issue in a schema (a question schema's "a question needs a description") on each node whose `out` or `verify.out` is that schema, where before it was listed but marked on no node.
