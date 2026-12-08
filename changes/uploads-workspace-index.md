---
packages: @parcha/agentrun-serve
kind: fix
---
In Mode 2, a workspace's `GET /v2/files` reads only that workspace's files. It used to read the record of every file on the server's uploads disk, one remote read each, to find its own, which took seconds on a server with a few thousand files. Each file a workspace's request makes is now also named in that workspace's index on the uploads disk (`files/workspaces/<digest>/<file_id>`). Deleting a file or sweeping it for retention removes the entry. The first such list after an upgrade reads every record as before and names the older files in the background; later lists use the index.
