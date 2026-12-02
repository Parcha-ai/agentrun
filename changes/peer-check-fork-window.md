---
packages: @parcha/agentrun-kernel
kind: fix
---
The model proxy's peer check no longer refuses the session's own process when a scan lands while a child it just started still holds a copy of its connection, between fork and exec. While every holder that is no pin is a pin's own child, the check looks again, a little later each time, for about a second; a child that still holds the socket then (a fork that keeps it) is refused as before, and any other holder is refused at once. A refusal's `model_proxy.peer` line says how many times it looked again (`rescans`).
