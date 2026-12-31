---
packages: @parcha/agentrun-serve
kind: fix
---
A deleted run leaves no copy: deleting a run, or its agent, also deletes the folder an import copied to a workspace's disk. While that disk can't be reached, or a page of the import may still write there, the DELETE answers `503 unavailable` and the next one finishes it. For agents copied with an earlier version, run the import again while their runs and old folders are still there: that puts their runs' copies on record.
