---
packages: @parcha/agentrun-serve
kind: feature
---
A run's `computer.sync` step line says more of its store calls and checks. For each store call that broke off, `broke_at` gives the seconds into the sync, the seconds since the store last answered, which try it was and its kind (`goaway`, `ping`, `frame`, `idle`, `closed` or `other`). For large files, `checks`, `check_bytes`, `check_ms` and `check_wait_ms` give how many checks ran, their bytes, their time and their wait.
