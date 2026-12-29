---
packages: repo
kind: fix
---
When a request allows an empty object, the CLI generator keeps the other alternative’s required constants in bodies built from flags without requiring those flags. The TypeScript generator now names the operation and path parameter instead of emitting an optional body overload with duplicate identifiers.
