---
packages: @parcha/agentrun-serve
kind: feature
---
Pane keys from the secret hook: in host-keys mode `agentrun-secret` (the pane's tool bridge, the Codex relay and the Codex front) lists the names the host grants the run's agent and asks the host for a command's values, per run and claim epoch; the claim's start asks for the values to mask (`mask`, or `mask_workspace` on a workspace disk). The pane's "Keys" instructions list the host's names, and Settings' grants are not read. A name starting `OP_` is never listed or given.
- Each command now shows on the run's timeline once the sandbox answers its start, with every key it starts with, on every pane path (one line per command, not per name). A command whose start the sandbox refused or never answered shows nothing as granted, and a key the run's operator GitHub token replaced is not shown as granted.
- With the hook URL set and a hook that does not parse, a pane gets no keys and every command that asks for them is refused; the runner's own grants are never read in their place.
