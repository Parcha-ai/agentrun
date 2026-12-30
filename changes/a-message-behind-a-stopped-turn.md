---
packages: @parcha/agentrun-serve
kind: fix
---
A stop ends the turn that is running, and a person's message that the model was not given yet is the next turn. A turn that a person stopped is never taken up again.
