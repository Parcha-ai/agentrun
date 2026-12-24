---
packages: @parcha/agentrun, repo
kind: fix
---
A message sent to a run that a stop or a cancel ended before the run took it is now named where the person looks. `agentrun codex`, `pi`, `grok` and `muse` say each new entry of the run's `refused_messages` once, by its id and with the server's reason; one read as the run ends is printed after the TUI closes, and a run whose session has just closed is read for up to 5 s until its end is written. The console's run page lists them all. Nothing is sent again, and a server that lists none says nothing.
