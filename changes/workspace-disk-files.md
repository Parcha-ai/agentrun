---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun, repo
kind: feature
---
EXPERIMENTAL: the files of a workspace's own disk are served at `GET /v2/workspace/disk/files` (a listing of `desk/` and `agents/`, or of the folder `?under=` names, such as a pane's `wt/<pane>`), `GET /v2/workspace/disk/files/{path}` (any file on the disk, every pane's folder included) and `PUT /v2/workspace/disk/files/{path}` (only under `desk/` and `agents/<agent>/`; `wt/`, `repos/` and the root are 403 `not_written_here`). `GET /v2/workspace/disk` now names each agent's folder and instructions file. The CLI gathers these under `agentrun fs`: `fs disk`, `fs setup`, `fs ls`, `fs cat PATH` and `fs write PATH --body @FILE`.
