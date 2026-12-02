---
packages: repo
kind: ci
---
The merge queue builds and verifies the archives of the release its commit will be cut into, and a release whose tree matches publishes those instead of building them again after the merge.
