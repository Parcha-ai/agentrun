---
packages: @parcha/agentrun-serve
kind: feature
---
Esc in a terminal attached to a pi run stops the turn, not the run, as in Codex and Claude Code runs: the turn ends interrupted, the run waits for its clients, and their next message is its next turn. A message sent while the turn ran, still unread at that stop, is the run's next turn. A person's stop while it waits ends the run stopped. The model request the stop cut is still booked on the run. A client's message sent after that stop is taken once; before, the run could take it up again after its end. A pi run with no clients attached behaves as before.
