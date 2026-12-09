---
packages: @parcha/agentrun-serve
kind: fix
---
A Claude Code pane whose CLI runs in the pane's jail no longer shows the jail's start-up line on the person's terminal. The jail says its gate (the runner's kernel version, its Landlock ABI, the CLI's loopback ports) on its stderr before it starts the CLI, and under a terminal that is the screen: the line was the first thing a person saw, and it stayed in the screen kept for the next viewer after they left or stopped. The runner now takes the jail's own lines from the head of each terminal's output and writes them to the run's log, redacted, at most 16 lines and 8 KiB (counted in UTF-8 bytes); everything after them reaches the screen as before. A pane whose CLI runs without the jail is unchanged. The jail itself is unchanged: what it enforces, and what it says, are the same.
