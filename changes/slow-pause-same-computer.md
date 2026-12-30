---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A run whose Archil computer is still being paused when its next claim comes gets that same computer back for up to 30 minutes, with its files, memory and programs. While the claim waits nobody ends the computer, and a stop ends the wait at once. Past 30 minutes the run goes on on a new computer. The runner's log says when such a wait begins (`paused_computer_wait`) and how it ended (`paused_computer_waited`: `seconds`, `then` same, new or stopped).
