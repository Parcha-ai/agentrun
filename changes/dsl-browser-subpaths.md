---
packages: @parcha/agentrun-dsl
kind: feature
---
`@parcha/agentrun-dsl/vocabulary`, `@parcha/agentrun-dsl/pointer-warning` and `@parcha/agentrun-dsl/system-one` are exported. Each imports no other package and none of Node's builtins, so a workflow editor in a browser bundles the node vocabulary, the pointer-warning text format and the System One question compiler beside `./graph` and `./edit`, without the package root (which reaches `node:crypto` and `node:fs`).
