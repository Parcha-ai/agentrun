---
packages: @parcha/agentrun-serve
kind: fix
---
In Mode 2, a workspace's `GET /v2/files` reads only that workspace's files. It used to read the record of every file on the server's uploads disk, one remote read each, to find its own, which took seconds on a server with a few thousand files. Each file is now also named in an index on the uploads disk (`files/workspaces/<the workspace's digest, or unscoped>/<file_id>`). Deleting a file or sweeping it for retention removes the entry. The first such list each server process serves reads every record as before and, in the background, names every file the index doesn't: those made before it, or by an older server after a rollback. Later lists use the index.
