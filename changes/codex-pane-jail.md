---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (a Codex pane): the session's `codex app-server` runs in the pane's jail (`agentrun-jail pane`, which the image carries) wherever the jail holds. It reads Codex's own install and nothing else of the server's disk, writes its home and its working folder, connects only to its model proxy, its sandbox's bridge and the pane's MCP server (ports 1024 and up, on loopback), and starts with the environment the pane names, none of the server's. Its commands still run in the run's sandbox.
- On a server where the jail can't confine a pane (no Landlock, or neither a uid of its own nor Linux 6.12's Landlock signal scope), that has no jail installed, or that runs as root, the CLI runs without the jail, with the same environment, and the server logs `pane_isolation: none` with the jail's words. As the server's user it can then read the server's keys, though none are in its environment. Elsewhere the server logs `pane_isolation: A` or `B`. Any other failure of the jail fails the pane.
- The front refuses a caller with the wrong token, or none, on every attach, before anything reaches app-server, and logs the refusal without the header.
- The server mirrors a pane's threads from Codex's home, which the jailed CLI can write, so it reads only regular files that are under that home's own `sessions/` folder and have no other name. A link the CLI makes there, whether to a file or a folder, a hard link, or `sessions/` itself replaced by a link, mirrors nothing.
- A stopped session ends app-server the way Codex ends itself: its input closes and it exits cleanly. Its jail gets SIGTERM only if it hasn't exited 5 seconds later, and SIGKILL after that.
