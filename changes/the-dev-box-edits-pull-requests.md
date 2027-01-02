---
packages: @parcha/agentrun-computer
kind: fix
---
`gh pr edit` works in a sandbox of the dev box image: its `gh` is GitHub CLI 2.108.0, installed ahead of Debian's on PATH. GitHub CLI's usage data is off in this image (`GH_TELEMETRY=false`).
