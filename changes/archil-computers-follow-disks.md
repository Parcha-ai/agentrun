---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
With placement or a regional key configured, Archil boxes, mounts, file access, serverless commands and
pane repository mirrors use the disk's region. Single-account servers keep the existing record formats by default.
With placement rules configured, GET and POST `/v2/workspace/disk` report the disk's
stored region in `workspace_disk.region`, even after placement changes.
In Mode 2 with an explicit workspace placement rule, a pane needs a ready workspace disk. Create it with
`POST /v2/workspace/disk` before starting the pane. Even after the rule is removed, a configured regional key
keeps pane admission and the runner on the ready workspace disk. An expired claim cannot replace its pin.
Serve remembers regional accounts supplied at startup when checking a launch and removing its files.
With placement and panes enabled, agent reads and save warnings no longer report the Archil sandbox
as unavailable when it can run in the workspace disk's region, even before that disk exists or is ready.
Each run still checks its own disk at start.
Serve records the region checked for a pane even if its agent has no disk or only an older disk ID.
If a workspace disk becomes ready after admission, the runner can use it in that region even after a
default change. In another region, start a new pane so Serve can check the computer there.
If the run's disk changes while the runner waits for the agent disk, the run fails with an explanation.
A run that resumes in a different region gets a fresh box.
At run end, cleanup checks both the current box region and any earlier parked box's region, including
after a stand-alone region change.
Cleanup in a region with a missing key stays pending for a later sweep.
The janitor also checks configured stand-alone regions for boxes left behind before a park.
