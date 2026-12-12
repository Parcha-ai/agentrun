---
packages: @parcha/agentrun-serve
kind: fix
---
When a run uses several Archil disks, the janitor now retries failed mount credential removals on every disk. Previously, a failure on one disk could leave another disk's credential active until it expired.
