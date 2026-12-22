---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` shows the run as it is. Its header names the run's model and folder from the start, where it showed Claude Code's own default. A file edit shows as `Update(FILE)`; it was left out. `/new` and `/reset` are refused as `/clear` is, and no longer reach the model as text. `/effort` says the run keeps the effort it was started with. A connection lost for longer than a few seconds is waited out for as long as the terminal is open, where it closed the terminal after about 7; it is spoken of only after 5 seconds, and so is its return. Leaving with two Ctrl-C or the left arrow ends the command, where it opened Claude Code's own list of sessions. With `--run`, a run that has ended is said to have ended, with the command that continues it; `agentrun codex` says so too. A run that waits at its cap is said to, with the command that raises it.
