---
packages: @parcha/agentrun-serve
kind: fix
---
A run in a workspace that names the workspace's own disk in `archil_disk` learns as a run on its agent's disk does. A run on any other disk it names still learns nothing. `GET /capabilities` says so with `features.workspace_disk_learns`.
