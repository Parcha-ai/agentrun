---
packages: @parcha/agentrun-serve
kind: feature
---
Pane keys from the secret hook: in host-keys mode `agentrun-secret` (the pane's tool bridge, the Codex relay and the Codex front) lists the names the host grants the run's agent and asks the host for a command's values, per run and claim epoch; the claim's start asks for the values to mask (`mask`, or `mask_workspace` on a workspace disk). The pane's "Keys" instructions list the host's names, and Settings' grants are not read. A name starting `OP_` is never listed or given.
- Each command now shows on the run's timeline as it starts, with every key it starts with, on every pane path (one line per command, not per name). A command that never starts shows nothing as granted, and a key the run's operator GitHub token replaced is not shown as granted.
