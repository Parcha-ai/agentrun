---
packages: repo
kind: fix
---
The repository's install takes cross-spawn 7.1.2 in place of 7.0.6 (GHSA-ghv9-86vm-4v8m, command injection on Windows when spawning batch files), through a pnpm override: the Pi packages pin 7.0.6.
