---
packages: @parcha/agentrun-harness-codex
kind: fix
---
When the process that runs a Codex model's scripts exits before it has said anything of a script, the model is now told the script was lost, that tool calls it had made may have completed, and the turn goes on, as for a script lost later. Before, the turn failed. A process that is still running and answered badly fails the turn as before.
