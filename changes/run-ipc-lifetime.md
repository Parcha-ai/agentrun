---
packages: @parcha/agentrun-serve
kind: fix
---
Linux runners with per-run users retire a slot when its user still owns or created a System V IPC object. Use the matching `agentrun-runas` helper and keep the three tables in `/proc/sysvipc` readable. Same-user runs are unchanged.
