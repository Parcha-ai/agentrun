---
packages: @parcha/agentrun-computer
kind: fix
---
Closing a Tensorlake SSH session now removes its temporary directory even when OpenSSH removes the control socket at the same time.
