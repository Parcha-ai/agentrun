---
packages: @parcha/agentrun-serve
kind: fix
---
A Mode 2 runner starts the Archil settings, key and existing disk reads alongside its other claim steps. The inputs reuse the disk read. Disk creation and binding wait for inputs after slot admission. A handback before inputs cancels the pending read. The runner mints mount credentials at first use.
