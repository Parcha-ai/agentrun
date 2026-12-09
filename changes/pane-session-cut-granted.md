---
packages: @parcha/agentrun-serve
kind: fix
---
A pane now cuts every value carried for its run, including the keys granted to it, out of each piece of its CLI's session files before journaling it. Line by line, each line stays valid JSON. The journal holds no such value raw, so neither does any reader of it, such as the run's timeline. Codex and pi both resume from a session file cut this way.
