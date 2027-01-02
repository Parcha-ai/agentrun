---
packages: repo
kind: ci
---
Serve tests that use a private folder under `/tmp` for the Docker daemon cache or a login home also run in a user namespace, where root's folders read as another user's.
