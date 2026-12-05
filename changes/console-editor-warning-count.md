---
packages: @parcha/agentrun-serve
kind: fix
---
The workflow editor's header counts warnings beside problems ("1 problem · 1 warning", or "Valid · 2 warnings" when the server takes the workflow), the way the problems list and the canvas's marks already tell them apart. Before, it counted only problems and read "Valid" over a list of warnings.
