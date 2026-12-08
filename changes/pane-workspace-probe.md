---
packages: @parcha/agentrun-serve
kind: feature
---
A runner now says, once, whether its host could give a pane's CLI its folder as `/workspace`: `pane_workspace: namespace yes`, or `no (STEP: ERRNO)` with the first step the host refused, logged beside `pane_isolation` when a Claude Code or agy pane starts. The jail's new `probe-workspace DIR` makes the answer in a child process: a user namespace mapping the runner's own ids, a mount namespace in it, a tmpfs root with DIR bound at `/workspace`, `pivot_root` into it, and its working folder `/workspace`. It changes nothing a pane runs with and never fails one. Today a Claude Code or agy pane's header shows the runner's folder, and this answer says whether a pane could be shown `/workspace` instead.
