---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (a Codex pane): the session's `codex app-server` runs in the pane's jail (`agentrun-jail pane`, which the image carries). It reads Codex's own install and nothing else of the server's disk, writes its home and its working folder, connects only to its model proxy, its sandbox's bridge and the pane's MCP server (ports 1024 and up, on loopback), and starts with the environment the pane names, none of the server's. Its commands still run in the run's sandbox.
- A server where the jail can't confine a pane's signals (neither a uid of its own nor Linux 6.12's Landlock signal scope), or that has no jail, refuses the pane: the run fails with `pane_isolation_unavailable` and the jail's words, and nothing runs. There is no switch to run a pane outside the jail.
- The front refuses a caller with the wrong token, or none, on every attach, before anything reaches app-server, and logs the refusal without the header.
