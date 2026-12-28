---
packages: @parcha/agentrun
kind: feature
---
`agentrun claude`, `codex`, `pi`, `grok` and `muse` go on with a run that has ended. `--run RUN_ID` on a completed or stopped run prints its last answer and asks for your next message right there, sends it, and opens the terminal on the whole conversation; before, it ended with "Run ... has ended" and the message had to be sent with `agentrun runs message` first. An empty line or Ctrl-C sends nothing.
- `--continue` opens the run last open in this folder on this server, still going or ended.
- `--task TEXT` with `--run` or `--continue` is sent as the run's next message; before, it was dropped with a line saying so. A run that waits for an answer or an approval gets neither it nor a typed message.
- A message the server can't take yet, and says when it can, is sent once more after that wait.
- The line a terminal leaves behind names one command for later instead of two.
