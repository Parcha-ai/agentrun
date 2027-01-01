---
packages: @parcha/agentrun-serve
kind: fix
---
A program started on a held desktop with `exec.run`, `process.start` or `computers_exec` opens on its screen: it gets the `DISPLAY` the computer's hello names, and a `DISPLAY` in the call's own `env` wins. The owner's calls on a running run's desktop (`POST /v2/runs/{id}/computer/call`) get it too.
