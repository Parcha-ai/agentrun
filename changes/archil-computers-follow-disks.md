---
packages: @parcha/agentrun-serve
kind: feature
---
Archil boxes, mounts, file access, serverless commands and pane repository mirrors use the disk's region.
In Mode 2 with an explicit workspace placement rule, a pane needs a ready workspace disk. Create it with
`POST /v2/workspace/disk` before starting the pane. A run that resumes in a different region gets a fresh box.
Cleanup uses the original box's recorded region and retries when its key is unavailable.
The janitor also checks configured stand-alone regions for boxes left behind before a park.
