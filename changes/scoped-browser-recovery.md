---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
The computer janitor can recover Kernel browser sessions from terminal runs when earlier cleanup failed. Recovery checks the session's server marker and rechecks the run before release.
