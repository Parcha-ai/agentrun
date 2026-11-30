---
packages: @parcha/agentrun-serve
kind: fix
---
A refused `definition.version` now says the number the request takes. An edit sent with the version its `GET` read back was told `definition.version is 2 here ..., e.g. 1`, with `example: 1`, which is the number just refused. Each version refusal now carries its own `example` and a `fix`: the next revision's number on an edit (`Send 2, or leave definition.version out.`), the current one for an unchanged definition, 1 on a create, and a version past the current one in the contract's `PUT .../definition` form (`Send a version past 1, such as 2.`).
