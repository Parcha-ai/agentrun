---
packages: @parcha/agentrun-kernel
kind: fix
---
An agent's program whose first thread has ended, while the rest of it runs on, can go on asking its model.
