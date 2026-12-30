---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
EXPERIMENTAL: `DELETE /v2/workspace/disk` (`deleteWorkspaceDisk`) deletes the request's workspace's own Archil disk, and
everything on it. It is 412 while the workspace has any agent (archived ones count), a live run is on the disk or a
computer holds a folder of it. From then until Archil confirms the disk is gone, nothing uses it; a delete that is not
confirmed is 424, and calling it again finishes it. It answers `removed` (null when there was no disk) within about 40
seconds; with Archil off and no disk stored it answers 200.
