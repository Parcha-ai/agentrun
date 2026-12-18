---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun, repo
kind: feature
---
EXPERIMENTAL: `DELETE /v2/workspace/disk/files/{path}` deletes one file of the workspace's own disk, under the write's rules: only under `desk/` and `agents/<agent>/` (`wt/`, `repos/` and the root are 403 `not_written_here`). A folder is 400 `invalid_file_path`; a file that is not there, or a workspace with no disk, is 404. The CLI's `agentrun fs rm PATH` sends it.
