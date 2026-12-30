---
packages: repo
kind: ci
---
The kernel registry test now uses the host's signal number for `SIGUSR1`, so it checks the correct exit status on macOS too.
