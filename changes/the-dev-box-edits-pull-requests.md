---
packages: @parcha/agentrun-computer
kind: fix
---
`gh pr edit` works in a sandbox of the dev box image: its `gh` is GitHub CLI 2.108.0, installed ahead of Debian's on PATH. This release of GitHub CLI collects pseudonymous telemetry by default; `GH_TELEMETRY=false` turns it off.
