---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude`, `codex`, `pi`, `grok` and `muse` given a `--run` id that is not on the server now name the server's address and point to `agentrun runs list` (with the same server flags), while keeping the plain message on a wrong address or proxy 404. A missing `--agent` id no longer appends the server's raw `not_found:` code and sentence behind the message.
