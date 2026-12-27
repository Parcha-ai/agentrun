---
packages: @parcha/agentrun-serve
kind: fix
---
A stop of a run that waits for a new model key is now kept: it answers `stopped: true`, the run reads `stopped`, and a message to the run continues it. While old and new servers run side by side during a release, an old one still reads such a run as waiting for its key.
