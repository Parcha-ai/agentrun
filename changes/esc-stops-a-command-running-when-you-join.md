---
packages: @parcha/agentrun
kind: fix
---
In `agentrun claude`, a command that was already running when the terminal joined the run is drawn at work, and Esc stops it. Before, the terminal drew it as waiting, showed no work, and Esc did nothing until the command had ended.
