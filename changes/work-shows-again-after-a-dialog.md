---
packages: @parcha/agentrun
kind: fix
---
In `agentrun claude`, a turn that works shows as working again within 2 seconds after one of Claude Code's own dialogs (`/help`, `/diff`) is closed, so Esc stops it. Before, the terminal showed no work and Esc did nothing until the answer's next words or the turn's end.
