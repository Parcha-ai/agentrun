---
packages: @parcha/agentrun-serve
kind: fix
---
A runner that shuts down normally no longer logs that the run's tools' end failed for a run on a computer only that runner can reach, such as a Docker container on its host: the run's background commands are stopped and its scratch swept before the computer is let go, as at a run's end. This is waited for 5 seconds at most, and less where the shutdown has less time left. A computer that did not answer it is asked nothing more before it is let go, and where it is not asked at all the log says that whether the tools ended is not known. A run with a moved source project in a process of its own is not covered.
