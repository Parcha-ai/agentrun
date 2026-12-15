---
packages: @parcha/agentrun-serve
kind: fix
---
Effort sets native model reasoning only. The console uses the selected harness and model's advertised choices; changing effort does not rewrite the prompt or silently promote an unsupported level.
