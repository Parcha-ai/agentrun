---
packages: repo
kind: feature
---
A server token can set `command_seconds` on a run to let background commands continue for 60 to 3600 seconds after their turn completes. The run reports `command_running.until` while they run and `files_writing` through the final save. A command that may outlive its turn starts without the run's own sign-ins.
