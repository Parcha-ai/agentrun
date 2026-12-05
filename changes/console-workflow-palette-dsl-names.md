---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve
kind: fix
---
`freshName` in `@parcha/agentrun-dsl/edit`, and so `placeholderNode`, counts a child workflow that holds no node yet: the keys its parent passes in, its input's properties and its output path's head. The console's workflow canvas now inserts each palette node as `placeholderNode`, so a new node takes its kind as its name, then `<kind>_2`, and never a name the workflow's code, reads or output path already use.
