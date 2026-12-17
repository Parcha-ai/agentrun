---
packages: @parcha/agentrun-serve
kind: feature
---
Set `AGENTRUN_ARCHIL_PLACEMENT=workspace=aws-us-east-1` to create new workspace disks in a separate Archil
region. Agent disks can have their own rule. With placement enabled, each disk keeps its region and scope across retries and placement
changes. Older records and uploads use the default region. Invalid rules stop startup, and a missing regional
key prevents access to disks there. A missing upload destination key or an inconsistent disk record returns 503. A disk row whose recorded scope
names another agent or workspace returns 503 on launches and on run file, recording and export reads, with or
without placement.
When two regions race to create a disk with different IDs, Serve removes the unused disk and the janitor
retries any unconfirmed deletion. Matching IDs and disks bound to a workspace or named by a launch
are protected from cleanup. If the owner row is missing, the janitor drops the cleanup record after
seven days and keeps the disk. Serve logs an error if the owner names a disk when its deletion finishes.
Removing a placement rule leaves existing disks in their recorded regions. Keep each regional key
available so Serve can reach those disks and the janitor can retry unused disk deletions.
With placement or a regional key configured, deleting a run on a workspace disk removes only that
run's folder. With neither configured, new disk writes and run deletion keep their previous behavior
and the janitor skips unused disk cleanup.
When regional accounts are enabled, deleting a run that named another agent's disk by ID uses the
disk's recorded region even after that agent is removed. If any current owner belongs to another
workspace, the server refuses the deletion with `403 forbidden`, even when the launch recorded a region.
Deleting the agent also stops at that folder. The error names the agent and explains how to resolve the
workspace mismatch. Serve keeps the run's launch record so deletion can finish after the correction.
