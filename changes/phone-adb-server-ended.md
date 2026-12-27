---
packages: @parcha/agentrun-computer
kind: fix
---
A phone's connection comes back when the adb server beside it has ended. Every try to connect again went to the server that was gone, until the wait was over and the phone was lost; now the next request starts a new one. A request already bound to a phone is not sent again.
