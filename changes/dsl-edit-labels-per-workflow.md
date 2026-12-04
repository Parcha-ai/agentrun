---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve
kind: fix
---
`rename` and `renameKey` in `@parcha/agentrun-dsl/edit` hold a label unique in its own workflow, not across child workflows: a node in one child may take a label a node in a sibling child holds, and a copied child's node may take back the label it was copied from. A child runs on state of its own and a run names its steps `<child>/<step>`, so the two never meet. A name in the same workflow, a key the child is passed, or the key it answers with is still refused. The console's workflow check no longer warns of a label two child workflows each use.
