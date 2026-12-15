---
packages: @parcha/agentrun-serve
kind: fix
---
Retry a failed pane activity write while the pane is still owned, so the run view can recover its busy or idle state without waiting for another turn.
