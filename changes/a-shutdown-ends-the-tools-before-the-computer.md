---
packages: @parcha/agentrun-serve
kind: fix
---
A runner that shuts down normally no longer logs that the run's tools' end failed for a run on a computer only that runner can reach, such as a Docker container on its host: the run's background commands are stopped and its scratch swept before the computer is let go, as at a run's end; this is waited for 5 seconds at most, and the folder's last save and the delete go on after it. A run with a moved source project in a process of its own is not covered.
