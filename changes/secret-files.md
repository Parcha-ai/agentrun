---
packages: @parcha/agentrun-serve
kind: feature
---
`agentrun-secret exec --files NAME[,NAME] -- cmd` (after `--keys`, or alone) gives each key to the command as a 0600 file in a fresh 0700 folder under `/dev/shm`, its path in `NAME_FILE`, removed when the command ends, on INT or TERM too. The value travels in the command's process environment under a carrier variable that no process the command starts sees, never in an argument or the command's text. A sandbox without `/dev/shm` as tmpfs refuses the command and writes nothing. The same on the pane's tool bridge, the Codex relay and the Codex front.
