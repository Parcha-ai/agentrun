---
packages: @parcha/agentrun-kernel
kind: fix
---
The model proxy's peer check no longer refuses the session's own process when a scan lands while a child it just started still holds a copy of its connection, between fork and exec. While every holder that is no pin is a pin's own child that has not exec'd yet (it runs the pin's own program, the same executable and command line), the check looks again, a little later each time, for about a second; a child that still holds the socket then (a fork that keeps it) is refused as before, and any other holder, a child that has exec'd included, is refused at once. A refusal's `model_proxy.peer` line says how many times it looked again (`rescans`).
