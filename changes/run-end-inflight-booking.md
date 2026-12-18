---
packages: @parcha/agentrun-serve
kind: fix
---
Serve books a model request at its hold when its reported-cost write fails while the run is ending, instead of leaving the request unbooked.
