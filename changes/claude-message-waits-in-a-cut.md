---
packages: @parcha/agentrun
kind: fix
---
A message typed in `agentrun claude` while the network is cut, or right after a stop, is no longer refused with "not connected to the run". It waits and goes in once when the run is back, and the terminal says so when that takes longer. If you leave before that, the command names the message that was not sent.
