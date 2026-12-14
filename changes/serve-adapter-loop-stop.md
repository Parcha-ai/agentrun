---
packages: @parcha/agentrun-serve
kind: fix
---
The adapter runner now uses the shared loop stop state, with no change in behaviour. A stop that keeps the computer still waits for release or the first later cancel, claim loss or shutdown.
