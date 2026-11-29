---
packages: @parcha/agentrun-serve
kind: fix
---
An Archil run disk now has a create that never replaces: a `PUT` with `If-None-Match: *` against the disk's S3 endpoint, and above 16 MiB a multipart upload whose complete carries the same condition. Archil answers it 412 when something is already at the path, and the file there is kept. `web_save` uses it on a Mode 2 run with no computer, so a file another writer makes at the path after web_save's check, such as a command the run ran, is no longer replaced. The run's MCP gateway now files a fal job's completed result at `evidence/fal/<request_id>.json` on the run's disk too, where before it filed none there. A folder at the path is kept as well. A create whose answer was lost and whose retry answers 412 reads the file back and counts as made only when the file there is its own bytes. So does a multipart complete that answers 200 with an error in its body, or whose answer is cut off; one whose body says PreconditionFailed is held.
