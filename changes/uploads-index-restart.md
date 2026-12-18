---
packages: @parcha/agentrun-serve
kind: fix
---
In Mode 2, the first workspace-scoped `GET /v2/files` after a server restart no longer reads every file's record on the uploads disk. A new server process trusts the uploads index only after its own background pass has checked it. Until then, each scoped list read every record, one remote read per file of every workspace, even when every file was already named. With 5,000 other workspaces' files and an assumed 20 ms per read, that was about 3 s for each list made while the pass ran. The pass now lists the index before it reads any record, and lists its folders in parallel instead of one at a time. A scoped list waits for that listing, then reads its own workspace's records and those of the files the pass found unnamed. After a restart on a disk whose files are all named, the list reads only its own records. A disk with files an older server wrote, as after a rollback, still has those files' records read until the pass names them.
