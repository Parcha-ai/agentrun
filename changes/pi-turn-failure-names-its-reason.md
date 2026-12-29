---
packages: @parcha/agentrun-serve
kind: fix
---
The log line of a failed Pi turn names more of its reasons where it said `no error given`: the status and code of the model proxy's own answer, a request over its model's window, and otherwise Pi's own reason for ending the turn. A run's record and its error are unchanged.
