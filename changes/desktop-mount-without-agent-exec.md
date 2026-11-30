---
packages: @parcha/agentrun-serve
kind: fix
---
A desktop whose agent has exec off (as the console launches one) now gets the run's folder mounted at `/workspace` wherever its provider mounts it and the desktop itself runs programs. Before, the mount followed the agent's exec, so `/workspace` on such a desktop was the desktop's own disk: a file the agent saved there through the desktop's own Terminal never reached the run's files, and the user got nothing. The agent's tools are unchanged: still no shell, no `computer.shell`, no `computer.processes` and no background tools. A desktop whose provider mounts nothing, or whose machine runs no programs, a phone and a browser still keep the run's folder apart and say so.
